import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createMemoryBackend, type MemoryFile } from '@/lib/backend/memoryBackend';
import type { FileDropEvent, StudyBackend } from '@/lib/backend/types';
import { documentDisplayName } from '@/lib/documentTitles';
import {
  type Annotation,
  type Bookmark,
  DEFAULT_PDF_LAYOUT,
  type DocumentSourceStatus,
  type PdfLayout,
  type ReaderSelection,
  type StudyDocument,
  type TxtAnchor,
} from '@/types/domain';

import {
  DEFAULT_CARD_SIZE,
  ROOT_CARD_GAP,
  ROOT_COLUMN_MAX_BOTTOM,
} from '@/features/mindmap/placement';
import {
  createStudySyncStore,
  DEFAULT_NOTEBOOK_TITLE,
  isAnnotationNeedsReview,
  isBookmarkNeedsReview,
  isCardNeedsReview,
  nextNodePosition,
  selectBookmarks,
  selectCardsNeedingReviewCount,
  selectDocumentAnnotations,
  selectHasUndoableAnnotationDeletion,
  selectHighlights,
  selectLatestUndoableAnnotationDeletion,
  selectLatestUndoableDeletion,
  selectLatestUndoableDeletionKind,
  selectNestingTargetTitle,
  selectRecentDocuments,
  selectReopenableDocumentId,
} from './useStudySyncStore';

const pdfAnchor = { format: 'pdf', pageIndex: 2, rects: [{ x: 0, y: 0, width: 0.5, height: 0.1 }] };
const txtAnchor: TxtAnchor = { format: 'txt', startByteOffset: 0, endByteOffset: 4, lineIndex: 0 };

describe('useStudySyncStore', () => {
  let backend: StudyBackend;
  let store: ReturnType<typeof createStudySyncStore>;

  const state = () => store.getState();

  /** Opens the next document offered by the memory backend's picker. */
  const openDocument = async () => {
    await state().openDocument();
    return state().activeDocumentId as string;
  };

  const select = (documentId: string, text = 'quoted text'): ReaderSelection => {
    const selection: ReaderSelection = {
      documentId,
      anchor: pdfAnchor as ReaderSelection['anchor'],
      text,
      imagePng: null,
    };
    state().setSelection(selection);
    return selection;
  };

  beforeEach(async () => {
    backend = createMemoryBackend({
      library: Object.fromEntries(
        ['a.pdf', 'b.epub', 'c.txt', 'd.md'].map((name) => [
          `/test/${name}`,
          new TextEncoder().encode(`content:${name}`),
        ]),
      ),
    });
    store = createStudySyncStore(backend);
    await state().initialize();
  });

  describe('initialize', () => {
    it('creates a default notebook on first run', () => {
      expect(state().status).toBe('ready');
      expect(state().notebook?.title).toBe(DEFAULT_NOTEBOOK_TITLE);
    });

    it('reopens the existing notebook with its graph', async () => {
      const documentId = await openDocument();
      select(documentId);
      await state().excerptSelection();
      const notebookId = state().notebook?.id;

      const reopened = createStudySyncStore(backend);
      await reopened.getState().initialize();

      expect(reopened.getState().notebook?.id).toBe(notebookId);
      expect(reopened.getState().nodes).toHaveLength(1);
      expect(reopened.getState().documents).toHaveLength(1);
    });

    it('reports failures', async () => {
      const failing = createMemoryBackend();
      vi.spyOn(failing, 'listDocuments').mockRejectedValue({ code: 'database', message: 'locked' });
      const failed = createStudySyncStore(failing);
      await failed.getState().initialize();
      expect(failed.getState().status).toBe('error');
      expect(failed.getState().error).toBe('locked');
    });
  });

  describe('Reader -> MindMap', () => {
    it('turns a selection into annotation, card and node, and clears it', async () => {
      const documentId = await openDocument();
      select(documentId);

      await state().excerptSelection();

      const { annotations, cards, nodes, selection, selectedNodeId } = state();
      expect(annotations).toHaveLength(1);
      expect(annotations[0]?.anchor).toEqual(pdfAnchor);
      expect(cards[0]?.annotationIds).toEqual([annotations[0]?.id]);
      expect(nodes[0]?.cardId).toBe(cards[0]?.id);
      expect(selection).toBeNull();
      expect(selectedNodeId).toBe(nodes[0]?.id);
    });

    it('exposes the new annotation as a highlight for its document only', async () => {
      const documentId = await openDocument();
      const otherId = await openDocument();
      state().activateDocument(documentId);
      select(documentId);
      await state().excerptSelection();

      expect(selectHighlights(state().annotations, documentId)).toEqual([
        {
          annotationId: state().annotations[0]?.id,
          anchor: pdfAnchor,
          color: state().annotations[0]?.color,
          style: 'highlight',
          hasNote: false,
        },
      ]);
      expect(selectHighlights(state().annotations, otherId)).toEqual([]);
    });

    it('marks highlights that carry a note, keeping line breaks and ignoring blank notes', async () => {
      const documentId = await openDocument();
      select(documentId, 'noted text');
      const created = await state().createAnnotationFromSelection({
        note: 'first line\nsecond line',
      });
      expect(created?.note).toBe('first line\nsecond line');
      expect(selectHighlights(state().annotations, documentId)[0]?.hasNote).toBe(true);

      await state().updateAnnotation(created?.id as string, { note: '   ', color: null });
      expect(selectHighlights(state().annotations, documentId)[0]?.hasNote).toBe(false);
    });

    it('nests under a card the reader selected, with a connecting edge', async () => {
      const documentId = await openDocument();
      select(documentId);
      await state().excerptSelection();
      const parentId = state().nodes[0]?.id as string;
      state().selectNode(parentId);

      select(documentId, 'second');
      await state().excerptSelection();

      const child = state().nodes[1];
      expect(child?.parentNodeId).toBe(parentId);
      expect(state().edges).toEqual([
        expect.objectContaining({ sourceNodeId: parentId, targetNodeId: child?.id }),
      ]);
      // The new card is selected so it can be found; the reader's choice stays the target.
      expect(state().selectedNodeId).toBe(child?.id);
      expect(state().nestingTargetNodeId).toBe(parentId);
    });

    it('keeps consecutive excerpts as separate roots when the canvas is untouched (#96)', async () => {
      const documentId = await openDocument();
      for (const text of ['one', 'two', 'three']) {
        select(documentId, text);
        await state().excerptSelection();
      }

      expect(state().nodes).toHaveLength(3);
      expect(state().nodes.map((node) => node.parentNodeId)).toEqual([null, null, null]);
      expect(state().edges).toEqual([]);
      expect(state().selectedNodeId).toBe(state().nodes[2]?.id);
      expect(state().nestingTargetNodeId).toBeNull();

      // The memory backend agrees: nothing was linked behind the store's back.
      const reopened = createStudySyncStore(backend);
      await reopened.getState().initialize();
      expect(reopened.getState().edges).toEqual([]);
      expect(reopened.getState().nodes.every((node) => node.parentNodeId === null)).toBe(true);
    });

    it('nests each excerpt under the chosen card as siblings, not a chain', async () => {
      const documentId = await openDocument();
      select(documentId, 'topic');
      await state().excerptSelection();
      const parentId = state().nodes[0]?.id as string;
      state().selectNode(parentId);

      for (const text of ['first', 'second']) {
        select(documentId, text);
        await state().excerptSelection();
      }

      const [, first, second] = state().nodes;
      expect(first?.parentNodeId).toBe(parentId);
      expect(second?.parentNodeId).toBe(parentId);
      expect(second?.posY).not.toBe(first?.posY);
      expect(state().edges.map((edge) => edge.sourceNodeId)).toEqual([parentId, parentId]);
    });

    it('creates a floating root once the reader clears the canvas selection', async () => {
      const documentId = await openDocument();
      select(documentId);
      await state().excerptSelection();
      state().selectNode(state().nodes[0]?.id as string);
      state().selectNode(null);
      expect(state().nestingTargetNodeId).toBeNull();

      select(documentId, 'second');
      await state().excerptSelection();
      expect(state().nodes[1]?.parentNodeId).toBeNull();
      expect(state().edges).toEqual([]);
    });

    it('tracks parent title for nested excerpts and clears target independently of selection (#127)', async () => {
      const documentId = await openDocument();
      select(documentId, 'Topic card');
      await state().excerptSelection();
      const parentNode = state().nodes[0];
      expect(parentNode).toBeDefined();
      expect(state().lastExcerptParentTitle).toBeNull();
      expect(state().revealRequest?.parentTitle).toBeUndefined();
      expect(
        selectNestingTargetTitle(state().nodes, state().cards, state().nestingTargetNodeId),
      ).toBeNull();

      // Jumping to source does not set the nesting target.
      state().jumpToNode(parentNode!.id);
      expect(state().nestingTargetNodeId).toBeNull();

      // setSelectedNode highlights visually without changing the nesting target.
      state().setSelectedNode(parentNode!.id);
      expect(state().selectedNodeId).toBe(parentNode!.id);
      expect(state().nestingTargetNodeId).toBeNull();

      // Deliberately selecting the card sets the nesting target and resolves its title.
      state().selectNode(parentNode!.id);
      expect(
        selectNestingTargetTitle(state().nodes, state().cards, state().nestingTargetNodeId),
      ).toBe('Topic card');

      select(documentId, 'Nested detail');
      await state().excerptSelection();
      expect(state().lastExcerptParentTitle).toBe('Topic card');
      expect(state().revealRequest?.parentTitle).toBe('Topic card');
      expect(state().nodes[1]?.parentNodeId).toBe(parentNode!.id);

      // Clearing the nesting target leaves selectedNodeId intact and makes the next excerpt a root.
      const childId = state().nodes[1]!.id;
      expect(state().selectedNodeId).toBe(childId);
      state().setNestingTarget(null);
      expect(state().nestingTargetNodeId).toBeNull();
      expect(state().selectedNodeId).toBe(childId);
      // Earlier revealRequest retains the parent title captured when that excerpt was created.
      expect(state().revealRequest?.parentTitle).toBe('Topic card');

      select(documentId, 'Independent root');
      await state().excerptSelection();
      expect(state().nodes[2]?.parentNodeId).toBeNull();
      expect(state().lastExcerptParentTitle).toBeNull();
      expect(state().revealRequest?.parentTitle).toBeUndefined();
    });

    it('uses reported DOM sizes and capture estimates so consecutive root excerpts never overlap (#128)', async () => {
      const documentId = await openDocument();
      const heights = [56, 180, 92, 220, 64, 140, 78, 160, 60, 110];
      for (let i = 0; i < heights.length; i += 1) {
        select(documentId, `Excerpt ${i + 1}`);
        await state().excerptSelection();
        const created = state().nodes.at(-1)!;
        state().reportNodeSizes({ [created.id]: { width: 240, height: heights[i]! } });
      }

      const placed = state().nodes.map((n, index) => ({
        x: n.posX,
        y: n.posY,
        width: 240,
        height: heights[index]!,
      }));
      expect(placed).toHaveLength(10);
      for (let i = 0; i < placed.length; i += 1) {
        for (let j = i + 1; j < placed.length; j += 1) {
          const a = placed[i]!;
          const b = placed[j]!;
          const overlaps =
            a.x < b.x + b.width &&
            a.x + a.width > b.x &&
            a.y < b.y + b.height &&
            a.y + a.height > b.y;
          expect(overlaps, `cards ${i} and ${j} must not overlap`).toBe(false);
        }
      }
    });

    it('reserves at least thumbnail-inclusive height for capture cards even after an early shorter measurement (#128)', async () => {
      const documentId = await openDocument();
      // Create a PDF capture card with a real 1x1 PNG.
      state().setSelection({
        documentId,
        anchor: pdfAnchor as ReaderSelection['anchor'],
        text: null,
        imagePng:
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      });
      await state().excerptSelection();
      const captureNode = state().nodes[0]!;
      const savedPos = { x: captureNode.posX, y: captureNode.posY };

      // Simulate an early pre-thumbnail DOM measurement (78 px) before the capture expands to ~148 px.
      state().reportNodeSizes({ [captureNode.id]: { width: 240, height: 78 } });

      select(documentId, 'Follow-up text root');
      await state().excerptSelection();
      const textNode = state().nodes[1]!;

      // Original capture card position stays untouched.
      expect({ x: state().nodes[0]!.posX, y: state().nodes[0]!.posY }).toEqual(savedPos);
      // Even when the capture card renders at 148 px (or full 220 px estimate), the text card clears it.
      const captureBottom = captureNode.posY + 148;
      const separated =
        textNode.posX >= captureNode.posX + 240 + ROOT_CARD_GAP ||
        textNode.posY >= captureBottom + ROOT_CARD_GAP;
      expect(separated).toBe(true);
    });

    it('asks the canvas to reveal each new card, without making it the nesting target', async () => {
      const documentId = await openDocument();
      const beforeExcerptNonce = state().excerptNonce;
      select(documentId);
      await state().excerptSelection();
      const first = state().revealRequest;
      expect(first).toEqual({ nonce: expect.any(Number), nodeId: state().nodes[0]?.id });
      expect(state().excerptNonce).toBe(beforeExcerptNonce + 1);

      select(documentId, 'second');
      await state().excerptSelection();
      const second = state().revealRequest;
      expect(second?.nodeId).toBe(state().nodes[1]?.id);
      expect(second?.nonce).not.toBe(first?.nonce);
      expect(state().excerptNonce).toBe(beforeExcerptNonce + 2);

      // A stale completion leaves the newer request pending.
      state().completeReveal(first?.nonce as number);
      expect(state().revealRequest).toBe(second);
      state().completeReveal(second?.nonce as number);
      expect(state().revealRequest).toBeNull();

      // Revealing an existing card is not a new excerpt.
      state().revealNode(state().nodes[0]?.id as string);
      expect(state().selectedNodeId).toBe(state().nodes[0]?.id);
      expect(state().nestingTargetNodeId).toBeNull();
      expect(state().revealRequest?.nodeId).toBe(state().nodes[0]?.id);
      expect(state().excerptNonce).toBe(beforeExcerptNonce + 2);
    });

    it('does nothing without a selection', async () => {
      const spy = vi.spyOn(backend, 'createExcerpt');
      await state().excerptSelection();
      expect(spy).not.toHaveBeenCalled();
    });

    it('ignores a double-click while the write is in flight', async () => {
      const documentId = await openDocument();
      select(documentId);
      const spy = vi.spyOn(backend, 'createExcerpt');
      await Promise.all([state().excerptSelection(), state().excerptSelection()]);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(state().nodes).toHaveLength(1);
    });

    it('keeps a selection made while the write was in flight', async () => {
      const documentId = await openDocument();
      select(documentId, 'first');
      const pending = state().excerptSelection();
      const newer = select(documentId, 'newer');
      await pending;
      expect(state().selection).toBe(newer);
    });

    it('keeps the selection and reports the error when the write fails', async () => {
      const documentId = await openDocument();
      const selection = select(documentId);
      vi.spyOn(backend, 'createExcerpt').mockRejectedValue({ code: 'io', message: 'disk full' });

      await state().excerptSelection();

      expect(state().selection).toBe(selection);
      expect(state().nodes).toEqual([]);
      expect(state().error).toBe('disk full');
      expect(state().isExcerpting).toBe(false);
      expect(state().revealRequest).toBeNull();
    });
  });

  describe('MindMap -> Reader', () => {
    const excerptIn = async (documentId: string) => {
      select(documentId);
      await state().excerptSelection();
      return state().nodes.at(-1)?.id as string;
    };

    it('publishes a jump carrying the anchor', async () => {
      const documentId = await openDocument();
      const nodeId = await excerptIn(documentId);

      state().jumpToNode(nodeId);

      expect(state().jumpRequest).toMatchObject({
        documentId,
        annotationId: state().annotations[0]?.id,
        anchor: pdfAnchor,
      });
    });

    it('activates the source document', async () => {
      const documentId = await openDocument();
      const nodeId = await excerptIn(documentId);
      await openDocument();
      expect(state().activeDocumentId).not.toBe(documentId);

      state().jumpToNode(nodeId);

      expect(state().activeDocumentId).toBe(documentId);
    });

    it('reopens a closed source document', async () => {
      const documentId = await openDocument();
      const nodeId = await excerptIn(documentId);
      state().closeDocument(documentId);
      expect(state().openDocumentIds).toEqual([]);

      state().jumpToNode(nodeId);

      expect(state().openDocumentIds).toEqual([documentId]);
      expect(state().activeDocumentId).toBe(documentId);
    });

    it('fires again when jumping twice to the same anchor', async () => {
      const documentId = await openDocument();
      const nodeId = await excerptIn(documentId);
      state().jumpToNode(nodeId);
      const first = state().jumpRequest?.nonce;
      state().jumpToNode(nodeId);
      expect(state().jumpRequest?.nonce).not.toBe(first);
    });

    it('does not let a stale completion clear a newer jump', async () => {
      const documentId = await openDocument();
      const nodeId = await excerptIn(documentId);
      state().jumpToNode(nodeId);
      const stale = state().jumpRequest?.nonce as number;
      state().jumpToNode(nodeId);

      state().completeJump(stale);
      expect(state().jumpRequest).not.toBeNull();

      state().completeJump(state().jumpRequest?.nonce as number);
      expect(state().jumpRequest).toBeNull();
    });

    it('can target a specific annotation of a merged card', async () => {
      const documentId = await openDocument();
      const nodeId = await excerptIn(documentId);
      const annotationId = state().annotations[0]?.id as string;
      state().jumpToNode(nodeId, annotationId);
      expect(state().jumpRequest?.annotationId).toBe(annotationId);
    });

    it('ignores unknown nodes', () => {
      state().jumpToNode('missing');
      expect(state().jumpRequest).toBeNull();
    });

    it('drops the pending jump when its document closes', async () => {
      const documentId = await openDocument();
      const nodeId = await excerptIn(documentId);
      state().jumpToNode(nodeId);
      state().closeDocument(documentId);
      expect(state().jumpRequest).toBeNull();
    });
  });

  describe('tabs', () => {
    it('does not duplicate a tab when the same file is opened again', async () => {
      const single = createStudySyncStore(
        createMemoryBackend({ library: { '/preview/a.txt': new Uint8Array() } }),
      );
      await single.getState().initialize();
      await single.getState().openDocument();
      await single.getState().openDocument();
      expect(single.getState().openDocumentIds).toHaveLength(1);
      expect(single.getState().documents).toHaveLength(1);
    });

    it('leaves state alone when the picker is cancelled', async () => {
      vi.spyOn(backend, 'pickDocument').mockResolvedValue(null);
      await state().openDocument();
      expect(state().openDocumentIds).toEqual([]);
      expect(state().error).toBeNull();
    });

    it('activates a neighbour when the active tab closes', async () => {
      const first = await openDocument();
      const second = await openDocument();
      const third = await openDocument();
      state().activateDocument(second);

      state().closeDocument(second);
      expect(state().activeDocumentId).toBe(third);

      state().closeDocument(third);
      expect(state().activeDocumentId).toBe(first);

      state().closeDocument(first);
      expect(state().activeDocumentId).toBeNull();
    });

    it('clears a selection belonging to the document left behind', async () => {
      const first = await openDocument();
      await openDocument();
      state().activateDocument(first);
      select(first);
      state().closeDocument(first);
      expect(state().selection).toBeNull();
    });

    it('opens dropped files, activates the latest one, and avoids duplicate tabs', async () => {
      const first = new File(['hello'], 'first.txt', { type: 'text/plain' });
      const second = new File(['world'], 'second.md', { type: 'text/markdown' });

      await state().dropFiles([first, second]);
      expect(state().documents.map((d) => d.title)).toEqual(['first', 'second']);
      const [firstId, secondId] = state().openDocumentIds;
      expect(state().openDocumentIds).toHaveLength(2);
      expect(state().activeDocumentId).toBe(secondId);

      await state().dropFiles([first]);
      expect(state().openDocumentIds).toEqual([firstId, secondId]);
      expect(state().activeDocumentId).toBe(firstId);
    });

    it('tracks unified dropFeedback across all-fail, partial, and clean HTML5 drop batches while preserving unrelated errors (#130)', async () => {
      // Unrelated global error from another operation must never be cleared or overwritten by drops.
      store.setState({ error: 'disk full' });

      // 1) All-fail batch sets dropFeedback.kind = 'error'.
      await state().dropFiles([
        new File(['doc'], 'First batch.docx', { type: 'application/octet-stream' }),
      ]);
      expect(state().error).toBe('disk full');
      expect(state().dropFeedback).toMatchObject({
        kind: 'error',
        message: "Couldn't open First batch.docx. SynapseRead opens PDF, EPUB, TXT, and Markdown.",
      });

      // 2) Partial-success batch replaces the previous all-fail drop feedback.
      await state().dropFiles([
        new File(['doc'], 'Second batch.docx', { type: 'application/octet-stream' }),
        new File(['hello'], 'Second batch.txt', { type: 'text/plain' }),
      ]);
      expect(state().documents.map((d) => d.title)).toEqual(['Second batch']);
      expect(state().openDocumentIds).toHaveLength(1);
      expect(state().error).toBe('disk full');
      expect(state().dropFeedback).toMatchObject({
        kind: 'partial',
        message: "Couldn't open Second batch.docx. SynapseRead opens PDF, EPUB, TXT, and Markdown.",
      });

      // 3) Clean batch clears dropFeedback while preserving unrelated global error.
      await state().dropFiles([new File(['clean'], 'Third batch.txt', { type: 'text/plain' })]);
      expect(state().documents.map((d) => d.title)).toEqual(['Second batch', 'Third batch']);
      expect(state().dropFeedback).toBeNull();
      expect(state().error).toBe('disk full');

      // 4) Dropped directory reports dedicated folder message and dismissDropFeedback clears it.
      await state().dropFiles([new File([], 'Course readings')], {
        directoryIndices: new Set([0]),
      });
      expect(state().dropFeedback).toMatchObject({
        kind: 'error',
        message:
          "Couldn't open folder Course readings. Folders can't be opened; drop the files inside.",
      });
      state().dismissDropFeedback();
      expect(state().dropFeedback).toBeNull();
      expect(state().error).toBe('disk full');
    });

    it('tracks unified dropFeedback across native onFileDrop batches while preserving unrelated errors (#130)', async () => {
      let emitDrop: ((event: FileDropEvent) => void) | undefined;
      const customBackend: StudyBackend = {
        ...backend,
        onFileDrop(listener) {
          emitDrop = listener;
          return () => undefined;
        },
      };
      const nativeStore = createStudySyncStore(customBackend);
      await nativeStore.getState().initialize();
      nativeStore.setState({ error: 'unrelated save error' });

      // All-fail native drop.
      emitDrop?.({
        type: 'drop',
        documents: [],
        errors: [
          {
            fileName: 'First batch.docx',
            code: 'unsupported_format',
            message: 'unsupported document format: docx',
          },
        ],
      });
      expect(nativeStore.getState().dropFeedback).toMatchObject({
        kind: 'error',
        message: "Couldn't open First batch.docx. SynapseRead opens PDF, EPUB, TXT, and Markdown.",
      });
      expect(nativeStore.getState().error).toBe('unrelated save error');

      // Partial-success native drop replaces all-fail drop feedback.
      emitDrop?.({
        type: 'drop',
        documents: [
          {
            id: 'doc-native-2',
            title: 'Second batch',
            filePath: '/native/Second batch.txt',
            fileHash: 'hash-native-2',
            format: 'txt',
            encoding: 'utf-8',
            lastCursorAnchor: null,
            createdAt: '2026-01-01T00:00:00Z',
          },
        ],
        errors: [
          {
            fileName: 'Second batch.docx',
            code: 'unsupported_format',
            message: 'unsupported document format: docx',
          },
        ],
      });
      expect(nativeStore.getState().openDocumentIds).toEqual(['doc-native-2']);
      expect(nativeStore.getState().dropFeedback).toMatchObject({
        kind: 'partial',
        message: "Couldn't open Second batch.docx. SynapseRead opens PDF, EPUB, TXT, and Markdown.",
      });
      expect(nativeStore.getState().error).toBe('unrelated save error');

      // Clean native drop clears dropFeedback while keeping global error untouched.
      emitDrop?.({
        type: 'drop',
        documents: [
          {
            id: 'doc-native-3',
            title: 'Third batch',
            filePath: '/native/Third batch.txt',
            fileHash: 'hash-native-3',
            format: 'txt',
            encoding: 'utf-8',
            lastCursorAnchor: null,
            createdAt: '2026-01-01T00:00:00Z',
          },
        ],
        errors: [],
      });
      expect(nativeStore.getState().openDocumentIds).toEqual(['doc-native-2', 'doc-native-3']);
      expect(nativeStore.getState().dropFeedback).toBeNull();
      expect(nativeStore.getState().error).toBe('unrelated save error');
    });

    it('keeps newer dropFeedback when an earlier HTML5 dropFiles() resolves late, while still opening its valid files (#130)', async () => {
      let releaseOlder!: () => void;
      const olderGate = new Promise<void>((resolve) => {
        releaseOlder = resolve;
      });
      const originalDropFiles = backend.dropFiles.bind(backend);
      const dropSpy = vi
        .spyOn(backend, 'dropFiles')
        .mockImplementationOnce(async (files, options) => {
          const result = await originalDropFiles(files, options);
          await olderGate;
          return result;
        });

      try {
        // Start older valid batch and keep it pending.
        const olderPromise = state().dropFiles([
          new File(['older content'], 'older.txt', { type: 'text/plain' }),
        ]);
        await Promise.resolve();

        // Newer failing batch completes first.
        await state().dropFiles([
          new File(['bad'], 'newer.docx', { type: 'application/octet-stream' }),
        ]);
        expect(state().dropFeedback).toMatchObject({
          kind: 'error',
          message: "Couldn't open newer.docx. SynapseRead opens PDF, EPUB, TXT, and Markdown.",
        });

        // Releasing the older valid batch still opens older.txt without clearing newer.docx's alert.
        releaseOlder();
        await olderPromise;
        expect(state().documents.map((d) => d.title)).toContain('older');
        expect(
          state().openDocumentIds.some(
            (id) => state().documents.find((d) => d.id === id)?.title === 'older',
          ),
        ).toBe(true);
        expect(state().dropFeedback).toMatchObject({
          kind: 'error',
          message: "Couldn't open newer.docx. SynapseRead opens PDF, EPUB, TXT, and Markdown.",
        });
      } finally {
        dropSpy.mockRestore();
      }
    });

    it('keeps newer dropFeedback when an earlier native drop completes late across listDocuments() or spawn_blocking (#130)', async () => {
      let emitDrop: ((event: FileDropEvent) => void) | undefined;
      let releaseListDocuments!: () => void;
      const listGate = new Promise<void>((resolve) => {
        releaseListDocuments = resolve;
      });
      const baseListDocuments = backend.listDocuments.bind(backend);
      let holdNextListDocuments = false;
      const customBackend: StudyBackend = {
        ...backend,
        async listDocuments() {
          const docs = await baseListDocuments();
          if (holdNextListDocuments) {
            holdNextListDocuments = false;
            await listGate;
          }
          return docs;
        },
        onFileDrop(listener) {
          emitDrop = listener;
          return () => undefined;
        },
      };
      const nativeStore = createStudySyncStore(customBackend);
      await nativeStore.getState().initialize();

      // Seed a known document so dropping it triggers async `listDocuments()` reconciliation.
      const known = await customBackend.dropFiles([
        new File(['known body'], 'known.txt', { type: 'text/plain' }),
      ]);
      const knownDoc = known.documents[0]!;
      nativeStore.setState({ documents: [knownDoc], openDocumentIds: [], activeDocumentId: null });

      // 1) Frontend reconciliation race: older native drop hangs in `listDocuments()`,
      //    newer failing drop completes immediately.
      holdNextListDocuments = true;
      emitDrop?.({ type: 'drop', documents: [knownDoc], errors: [], batchSeq: 1 });
      await Promise.resolve();

      emitDrop?.({
        type: 'drop',
        documents: [],
        errors: [
          {
            fileName: 'newer.docx',
            code: 'unsupported_format',
            message: 'unsupported document format: docx',
          },
        ],
        batchSeq: 2,
      });
      expect(nativeStore.getState().dropFeedback).toMatchObject({
        kind: 'error',
        message: "Couldn't open newer.docx. SynapseRead opens PDF, EPUB, TXT, and Markdown.",
      });

      releaseListDocuments();
      await vi.waitFor(() => {
        expect(nativeStore.getState().openDocumentIds).toContain(knownDoc.id);
      });
      expect(nativeStore.getState().dropFeedback).toMatchObject({
        kind: 'error',
        message: "Couldn't open newer.docx. SynapseRead opens PDF, EPUB, TXT, and Markdown.",
      });

      // 2) Rust `spawn_blocking` race: batchSeq 4 (newer error) arrives before batchSeq 3 (older valid).
      emitDrop?.({
        type: 'drop',
        documents: [],
        errors: [
          {
            fileName: 'newest.docx',
            code: 'unsupported_format',
            message: 'unsupported document format: docx',
          },
        ],
        batchSeq: 4,
      });
      expect(nativeStore.getState().dropFeedback).toMatchObject({
        kind: 'error',
        message: "Couldn't open newest.docx. SynapseRead opens PDF, EPUB, TXT, and Markdown.",
      });

      const brandNewDoc = {
        id: 'doc-late-native',
        title: 'late-valid',
        filePath: '/native/late-valid.txt',
        fileHash: 'hash-late-native',
        format: 'txt' as const,
        encoding: 'utf-8',
        lastCursorAnchor: null,
        createdAt: '2026-01-01T00:00:00Z',
      };
      emitDrop?.({ type: 'drop', documents: [brandNewDoc], errors: [], batchSeq: 3 });
      expect(nativeStore.getState().openDocumentIds).toContain('doc-late-native');
      expect(nativeStore.getState().dropFeedback).toMatchObject({
        kind: 'error',
        message: "Couldn't open newest.docx. SynapseRead opens PDF, EPUB, TXT, and Markdown.",
      });
    });

    it('commits dropFeedback from raw batch results even when Recent supersedes native or HTML5 document reconciliation (#130)', async () => {
      // --- Native drop path ---
      let emitDrop: ((event: FileDropEvent) => void) | undefined;
      const listResolvers: Array<() => void> = [];
      const baseListDocuments = backend.listDocuments.bind(backend);
      let holdNextListDocuments = false;
      const nativeBackend: StudyBackend = {
        ...backend,
        async listDocuments() {
          const docs = await baseListDocuments();
          if (holdNextListDocuments) {
            holdNextListDocuments = false;
            await new Promise<void>((resolve) => {
              listResolvers.push(resolve);
            });
          }
          return docs;
        },
        onFileDrop(listener) {
          emitDrop = listener;
          return () => undefined;
        },
      };
      const nativeStore = createStudySyncStore(nativeBackend);
      await nativeStore.getState().initialize();

      const seeded = await nativeBackend.dropFiles([
        new File(['known body'], 'known-recent.txt', { type: 'text/plain' }),
      ]);
      const knownDoc = seeded.documents[0]!;
      nativeStore.setState({ documents: [knownDoc], openDocumentIds: [], activeDocumentId: null });

      // Seed an existing alert (batchSeq 1).
      emitDrop?.({
        type: 'drop',
        documents: [],
        errors: [
          {
            fileName: 'initial.docx',
            code: 'unsupported_format',
            message: 'unsupported document format: docx',
          },
        ],
        batchSeq: 1,
      });
      expect(nativeStore.getState().dropFeedback?.kind).toBe('error');

      // 1) Pure-success native drop (batchSeq 3) hangs in `listDocuments()` while Recent opens the same TXT:
      //    alert must clear, batch sequence must advance to 3, and late older batchSeq 2 must not resurrect an alert.
      holdNextListDocuments = true;
      emitDrop?.({ type: 'drop', documents: [knownDoc], errors: [], batchSeq: 3 });
      await nativeStore.getState().reopenRecentDocument(knownDoc.id);
      listResolvers.shift()?.();
      await Promise.resolve();
      await Promise.resolve();

      expect(nativeStore.getState().openDocumentIds).toContain(knownDoc.id);
      expect(nativeStore.getState().dropFeedback).toBeNull();

      emitDrop?.({
        type: 'drop',
        documents: [],
        errors: [
          {
            fileName: 'older.docx',
            code: 'unsupported_format',
            message: 'unsupported document format: docx',
          },
        ],
        batchSeq: 2,
      });
      expect(nativeStore.getState().dropFeedback).toBeNull();

      // 2) Mixed native drop (valid TXT + newer.docx, batchSeq 4) hangs in `listDocuments()` while Recent opens the same TXT:
      //    feedback must stay 'partial' (yellow notice), never misclassified as 'error'.
      nativeStore.getState().closeDocument(knownDoc.id);
      holdNextListDocuments = true;
      emitDrop?.({
        type: 'drop',
        documents: [knownDoc],
        errors: [
          {
            fileName: 'newer.docx',
            code: 'unsupported_format',
            message: 'unsupported document format: docx',
          },
        ],
        batchSeq: 4,
      });
      await nativeStore.getState().reopenRecentDocument(knownDoc.id);
      listResolvers.shift()?.();
      await Promise.resolve();
      await Promise.resolve();

      expect(nativeStore.getState().openDocumentIds).toContain(knownDoc.id);
      expect(nativeStore.getState().dropFeedback).toMatchObject({
        kind: 'partial',
        message: "Couldn't open newer.docx. SynapseRead opens PDF, EPUB, TXT, and Markdown.",
      });

      // --- HTML5 drop path ---
      const htmlKnownFile = new File(['html known body'], 'html-known.txt', {
        type: 'text/plain',
      });
      await state().dropFiles([htmlKnownFile]);
      const htmlKnownDoc = state().documents.find((d) => d.title === 'html-known')!;
      state().closeDocument(htmlKnownDoc.id);

      // Seed an existing alert on HTML5 channel.
      await state().dropFiles([
        new File(['bad'], 'first-html.docx', { type: 'application/octet-stream' }),
      ]);
      expect(state().dropFeedback?.kind).toBe('error');

      let releaseHtmlOlder!: () => void;
      const htmlOlderGate = new Promise<void>((resolve) => {
        releaseHtmlOlder = resolve;
      });
      let releaseHtmlValid!: () => void;
      const htmlValidGate = new Promise<void>((resolve) => {
        releaseHtmlValid = resolve;
      });
      let releaseHtmlList!: () => void;
      const htmlListGate = new Promise<void>((resolve) => {
        releaseHtmlList = resolve;
      });

      const origDropFiles = backend.dropFiles.bind(backend);
      const origListDocs = backend.listDocuments.bind(backend);
      const htmlDropSpy = vi
        .spyOn(backend, 'dropFiles')
        .mockImplementationOnce(async (files, options) => {
          const result = await origDropFiles(files, options);
          await htmlOlderGate;
          return result;
        })
        .mockImplementationOnce(async (files, options) => {
          const result = await origDropFiles(files, options);
          await htmlValidGate;
          return result;
        })
        .mockImplementationOnce(async (files, options) => {
          const result = await origDropFiles(files, options);
          return result;
        });
      const htmlListSpy = vi.spyOn(backend, 'listDocuments').mockImplementationOnce(async () => {
        const docs = await origListDocs();
        await htmlListGate;
        return docs;
      });

      try {
        // Older failing HTML5 batch (seq N) hangs in dropFiles.
        const olderHtmlPromise = state().dropFiles([
          new File(['bad'], 'older-html.docx', { type: 'application/octet-stream' }),
        ]);
        await Promise.resolve();

        // Newer pure-success HTML5 batch (seq N+1) hangs in dropFiles, then hits hasSeqConflict + empty resolved via Recent.
        const validHtmlPromise = state().dropFiles([htmlKnownFile]);
        await Promise.resolve();
        await state().reopenRecentDocument(htmlKnownDoc.id);
        releaseHtmlValid();
        await Promise.resolve();
        // Bump refreshSeq again while `listDocuments()` reconciliation is held so `resolved` becomes empty.
        await state().reopenRecentDocument(htmlKnownDoc.id);
        releaseHtmlList();
        await validHtmlPromise;

        expect(state().openDocumentIds).toContain(htmlKnownDoc.id);
        expect(state().dropFeedback).toBeNull();

        // Releasing the older failing HTML5 batch must not restore an alert after seq N+1 succeeded.
        releaseHtmlOlder();
        await olderHtmlPromise;
        expect(state().dropFeedback).toBeNull();

        // Mixed HTML5 batch where Recent supersedes document reconciliation still classifies as 'partial'.
        state().closeDocument(htmlKnownDoc.id);
        const mixedPromise = state().dropFiles([
          htmlKnownFile,
          new File(['bad'], 'mixed-html.docx', { type: 'application/octet-stream' }),
        ]);
        await state().reopenRecentDocument(htmlKnownDoc.id);
        await mixedPromise;
        expect(state().dropFeedback).toMatchObject({
          kind: 'partial',
          message: "Couldn't open mixed-html.docx. SynapseRead opens PDF, EPUB, TXT, and Markdown.",
        });
      } finally {
        htmlDropSpy.mockRestore();
        htmlListSpy.mockRestore();
      }
    });

    it('tracks native window drag state and opens documents from onFileDrop events', async () => {
      let emitDrop: ((event: FileDropEvent) => void) | undefined;
      const customBackend: StudyBackend = {
        ...backend,
        onFileDrop(listener) {
          emitDrop = listener;
          return () => undefined;
        },
      };
      const nativeStore = createStudySyncStore(customBackend);
      await nativeStore.getState().initialize();

      emitDrop?.({ type: 'enter' });
      expect(nativeStore.getState().isDraggingFile).toBe(true);

      emitDrop?.({ type: 'leave' });
      expect(nativeStore.getState().isDraggingFile).toBe(false);

      emitDrop?.({ type: 'enter' });
      emitDrop?.({
        type: 'drop',
        documents: [
          {
            id: 'doc-native-1',
            title: 'native-book',
            filePath: '/native/native-book.pdf',
            fileHash: 'hash-1',
            format: 'pdf',
            encoding: 'utf-8',
            lastCursorAnchor: null,
            createdAt: '2026-01-01T00:00:00Z',
          },
        ],
        errors: [],
      });

      expect(nativeStore.getState().isDraggingFile).toBe(false);
      expect(nativeStore.getState().activeDocumentId).toBe('doc-native-1');
      expect(nativeStore.getState().openDocumentIds).toEqual(['doc-native-1']);
    });

    it('buffers cold-launch native open events until initialize finishes and preserves restored tabs (#215)', async () => {
      // Seed one already-open document in the persisted session.
      const existing = (await backend.pickDocument())?.document ?? null;
      expect(existing).not.toBeNull();
      await backend.saveWorkspaceSession({
        openDocumentIds: [existing!.id],
        activeDocumentId: existing!.id,
        immersive: false,
      });

      let emitDrop: ((event: FileDropEvent) => void) | undefined;
      let releaseListDocuments: (() => void) | undefined;
      const listGate = new Promise<void>((resolve) => {
        releaseListDocuments = resolve;
      });
      const customBackend: StudyBackend = {
        ...backend,
        async listDocuments() {
          await listGate;
          return backend.listDocuments();
        },
        onFileDrop(listener) {
          emitDrop = listener;
          return () => undefined;
        },
      };

      const coldStore = createStudySyncStore(customBackend);
      const initPromise = coldStore.getState().initialize();

      // OS open event arrives while `initialize()` is still loading the saved session.
      emitDrop?.({
        type: 'drop',
        batchSeq: 1,
        documents: [
          {
            id: 'doc-finder-cold',
            title: 'course-reading',
            filePath: '/finder/course-reading.epub',
            fileHash: 'hash-cold-1',
            format: 'epub',
            encoding: 'utf-8',
            lastCursorAnchor: null,
            createdAt: '2026-01-01T00:00:00Z',
          },
        ],
        errors: [
          {
            fileName: 'slides.docx',
            code: 'unsupported_format',
            message: 'unsupported document format: docx',
          },
        ],
      });

      // Still loading: not yet applied before initialize commits.
      expect(coldStore.getState().status).toBe('loading');
      expect(coldStore.getState().openDocumentIds).toEqual([]);

      releaseListDocuments?.();
      await initPromise;

      // Restored tab stays open, cold-launched Finder document opens on top and
      // becomes active, and partial errors are surfaced in dropFeedback.
      expect(coldStore.getState().status).toBe('ready');
      expect(coldStore.getState().openDocumentIds).toEqual([existing!.id, 'doc-finder-cold']);
      expect(coldStore.getState().activeDocumentId).toBe('doc-finder-cold');
      expect(coldStore.getState().dropFeedback?.kind).toBe('partial');
      expect(coldStore.getState().dropFeedback?.message).toContain('slides.docx');
    });

    it('verifies already-registered documents opened during cold launch before activating (#215, #214)', async () => {
      const existing = (await backend.pickDocument())?.document ?? null;
      expect(existing).not.toBeNull();
      const verifySpy = vi.spyOn(backend, 'verifyDocumentSource').mockResolvedValue({
        documentId: existing!.id,
        state: 'changed',
        currentFileHash: 'hash-edited-on-disk',
        fileSizeBytes: 123,
      });

      let emitDrop: ((event: FileDropEvent) => void) | undefined;
      const customBackend: StudyBackend = {
        ...backend,
        verifyDocumentSource: (id) => backend.verifyDocumentSource(id),
        onFileDrop(listener) {
          emitDrop = listener;
          return () => undefined;
        },
      };

      const coldStore = createStudySyncStore(customBackend);
      // Fires even before `initialize()` starts (`status === 'idle'`).
      emitDrop?.({
        type: 'drop',
        batchSeq: 1,
        documents: [existing!],
        errors: [],
      });

      await coldStore.getState().initialize();
      await vi.waitFor(() => {
        expect(coldStore.getState().activeDocumentId).toBe(existing!.id);
        expect(coldStore.getState().documentSourceStatuses[existing!.id]?.state).toBe('changed');
      });
      expect(verifySpy).toHaveBeenCalledWith(existing!.id);
      verifySpy.mockRestore();
    });

    it('keeps newer active tab, selection, and persisted session when an older native batch finishes hashing later (#241)', async () => {
      const { documents: olderRegistered } = await backend.dropFiles([
        new File(['older large text'], 'Older.txt', { type: 'text/plain' }),
      ]);
      const { documents: newerRegistered } = await backend.dropFiles([
        new File(['newer tiny text'], 'Newer.txt', { type: 'text/plain' }),
      ]);
      const olderDoc = olderRegistered[0]!;
      const newerDoc = newerRegistered[0]!;

      let emitDrop: ((event: FileDropEvent) => void) | undefined;
      const customBackend: StudyBackend = {
        ...backend,
        onFileDrop(listener) {
          emitDrop = listener;
          return () => undefined;
        },
      };
      const nativeStore = createStudySyncStore(customBackend);
      await nativeStore.getState().initialize();

      // Newer batch (seq 2) finishes hashing first and becomes active.
      emitDrop?.({
        type: 'drop',
        batchSeq: 2,
        documents: [newerDoc],
        errors: [],
      });
      await vi.waitFor(() => {
        expect(nativeStore.getState().activeDocumentId).toBe(newerDoc.id);
      });

      // Reader builds a selection inside Newer before Older finishes.
      nativeStore.getState().setSelection({
        documentId: newerDoc.id,
        text: 'selected phrase',
        imagePng: null,
        anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 15, lineIndex: 0 },
      });

      // Older batch (seq 1) finishes hashing later.
      emitDrop?.({
        type: 'drop',
        batchSeq: 1,
        documents: [olderDoc],
        errors: [],
      });

      await vi.waitFor(() => {
        expect(nativeStore.getState().openDocumentIds).toEqual([newerDoc.id, olderDoc.id]);
      });
      expect(nativeStore.getState().activeDocumentId).toBe(newerDoc.id);
      expect(nativeStore.getState().selection?.documentId).toBe(newerDoc.id);
      expect(nativeStore.getState().selection?.text).toBe('selected phrase');
      expect(nativeStore.getState().documentSourceStatuses[olderDoc.id]?.state).toBe('ok');

      await vi.waitFor(async () => {
        const saved = await backend.getWorkspaceSession();
        expect(saved.openDocumentIds).toEqual([newerDoc.id, olderDoc.id]);
        expect(saved.activeDocumentId).toBe(newerDoc.id);
      });
    });

    it('keeps newer active tab and selection during cold launch when older known-doc verification resolves later (#241)', async () => {
      const restored = (await backend.pickDocument())?.document ?? null;
      const olderKnown = (await backend.pickDocument())?.document ?? null;
      expect(restored).not.toBeNull();
      expect(olderKnown).not.toBeNull();
      await backend.saveWorkspaceSession({
        openDocumentIds: [restored!.id],
        activeDocumentId: restored!.id,
        immersive: false,
      });

      let resolveOlderVerify: ((status: DocumentSourceStatus) => void) | undefined;
      const olderVerifyPromise = new Promise<DocumentSourceStatus>((resolve) => {
        resolveOlderVerify = resolve;
      });
      let emitDrop: ((event: FileDropEvent) => void) | undefined;
      const customBackend: StudyBackend = {
        ...backend,
        verifyDocumentSource(id) {
          if (id === olderKnown!.id) return olderVerifyPromise;
          return backend.verifyDocumentSource(id);
        },
        onFileDrop(listener) {
          emitDrop = listener;
          return () => undefined;
        },
      };

      const coldStore = createStudySyncStore(customBackend);

      // Register NewerCold in the backend as Rust does right before emitting the event,
      // while `initialize()` has not run yet (and keep it absent from the pre-drop snapshot).
      const { documents: newerColdRegistered } = await backend.dropFiles([
        new File(['newer cold text'], 'NewerCold.txt', { type: 'text/plain' }),
      ]);
      const newerCold = newerColdRegistered[0]!;

      // Cold-launch batches queued before initialize finishes:
      // seq 1 is an already-registered doc (slow verify); seq 2 is a newer partial batch.
      emitDrop?.({
        type: 'drop',
        batchSeq: 1,
        documents: [olderKnown!],
        errors: [],
      });
      emitDrop?.({
        type: 'drop',
        batchSeq: 2,
        documents: [newerCold],
        errors: [
          {
            fileName: 'slides.docx',
            code: 'unsupported_format',
            message: 'unsupported document format: docx',
          },
        ],
      });

      await coldStore.getState().initialize();

      // Restored tab stays open, NewerCold activates once verified, partial feedback is shown.
      await vi.waitFor(() => {
        expect(coldStore.getState().openDocumentIds).toEqual([restored!.id, newerCold.id]);
        expect(coldStore.getState().activeDocumentId).toBe(newerCold.id);
      });
      expect(coldStore.getState().dropFeedback?.kind).toBe('partial');
      expect(coldStore.getState().dropFeedback?.message).toContain('slides.docx');

      coldStore.getState().setSelection({
        documentId: newerCold.id,
        text: 'keep selection',
        imagePng: null,
        anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 14, lineIndex: 0 },
      });

      // Now older known doc's source verification finishes with `changed`.
      resolveOlderVerify?.({
        documentId: olderKnown!.id,
        state: 'changed',
        currentFileHash: 'hash-older-edited',
        fileSizeBytes: 512,
      });

      await vi.waitFor(() => {
        expect(coldStore.getState().openDocumentIds).toEqual([
          restored!.id,
          newerCold.id,
          olderKnown!.id,
        ]);
      });

      expect(coldStore.getState().documentSourceStatuses[olderKnown!.id]?.state).toBe('changed');
      expect(coldStore.getState().activeDocumentId).toBe(newerCold.id);
      expect(coldStore.getState().selection?.text).toBe('keep selection');
      expect(coldStore.getState().dropFeedback?.kind).toBe('partial');
      expect(coldStore.getState().dropFeedback?.message).toContain('slides.docx');

      await vi.waitFor(async () => {
        const saved = await backend.getWorkspaceSession();
        expect(saved.openDocumentIds).toEqual([restored!.id, newerCold.id, olderKnown!.id]);
        expect(saved.activeDocumentId).toBe(newerCold.id);
      });
    });

    it('still activates an older successful batch when a newer native batch failed completely (#241)', async () => {
      const { documents: olderRegistered } = await backend.dropFiles([
        new File(['older valid text'], 'OlderOk.txt', { type: 'text/plain' }),
      ]);
      const olderOk = olderRegistered[0]!;

      let emitDrop: ((event: FileDropEvent) => void) | undefined;
      const customBackend: StudyBackend = {
        ...backend,
        onFileDrop(listener) {
          emitDrop = listener;
          return () => undefined;
        },
      };
      const nativeStore = createStudySyncStore(customBackend);
      await nativeStore.getState().initialize();

      // Newer batch (seq 2) fails completely.
      emitDrop?.({
        type: 'drop',
        batchSeq: 2,
        documents: [],
        errors: [
          {
            fileName: 'unsupported.docx',
            code: 'unsupported_format',
            message: 'unsupported document format: docx',
          },
        ],
      });
      expect(nativeStore.getState().dropFeedback?.kind).toBe('error');
      expect(nativeStore.getState().dropFeedback?.message).toContain('unsupported.docx');
      expect(nativeStore.getState().activeDocumentId).toBeNull();

      // Older batch (seq 1) finishes later with a valid document: must activate,
      // while preserving the newer batch's error feedback.
      emitDrop?.({
        type: 'drop',
        batchSeq: 1,
        documents: [olderOk],
        errors: [],
      });

      await vi.waitFor(() => {
        expect(nativeStore.getState().openDocumentIds).toEqual([olderOk.id]);
        expect(nativeStore.getState().activeDocumentId).toBe(olderOk.id);
      });
      expect(nativeStore.getState().dropFeedback?.kind).toBe('error');
      expect(nativeStore.getState().dropFeedback?.message).toContain('unsupported.docx');

      await vi.waitFor(async () => {
        const saved = await backend.getWorkspaceSession();
        expect(saved.openDocumentIds).toEqual([olderOk.id]);
        expect(saved.activeDocumentId).toBe(olderOk.id);
      });
    });

    it('does not let an older overlapping batch invalidate a newer in-flight verification for a shared document (#241)', async () => {
      // `Shared.txt` is already registered before the two native open batches arrive.
      const { documents: sharedRegistered } = await backend.dropFiles([
        new File(['shared original text'], 'Shared.txt', { type: 'text/plain' }),
      ]);
      const sharedDoc = sharedRegistered[0]!;

      let resolveSharedVerify: ((status: DocumentSourceStatus) => void) | undefined;
      const sharedVerifyPromise = new Promise<DocumentSourceStatus>((resolve) => {
        resolveSharedVerify = resolve;
      });
      let sharedVerifyCalls = 0;
      let emitDrop: ((event: FileDropEvent) => void) | undefined;
      const customBackend: StudyBackend = {
        ...backend,
        verifyDocumentSource(id) {
          if (id === sharedDoc.id) {
            sharedVerifyCalls += 1;
            return sharedVerifyPromise;
          }
          return backend.verifyDocumentSource(id);
        },
        onFileDrop(listener) {
          emitDrop = listener;
          return () => undefined;
        },
      };

      const nativeStore = createStudySyncStore(customBackend);
      await nativeStore.getState().initialize();

      // Rust registers `Big.txt` and `OlderOnly.txt` right before emitting batch 1.
      const { documents: olderUniqueRegistered } = await backend.dropFiles([
        new File(['big file bytes'], 'Big.txt', { type: 'text/plain' }),
        new File(['older only bytes'], 'OlderOnly.txt', { type: 'text/plain' }),
      ]);
      const bigDoc = olderUniqueRegistered[0]!;
      const olderOnlyDoc = olderUniqueRegistered[1]!;

      // 1. Newer batch (seq 2) for `Shared.txt` arrives first and starts verifying `Shared.txt`.
      emitDrop?.({
        type: 'drop',
        batchSeq: 2,
        documents: [sharedDoc],
        errors: [],
      });
      expect(sharedVerifyCalls).toBe(1);

      // 2. Older batch (seq 1) containing `[Big, Shared, OlderOnly]` arrives while seq 2's
      //    verification is still in flight. It must open its unique files without bumping
      //    `Shared.txt`'s refresh sequence.
      emitDrop?.({
        type: 'drop',
        batchSeq: 1,
        documents: [bigDoc, sharedDoc, olderOnlyDoc],
        errors: [],
      });
      expect(sharedVerifyCalls).toBe(1);
      expect(nativeStore.getState().openDocumentIds).toEqual([bigDoc.id, olderOnlyDoc.id]);

      // 3. Release newer batch's `verifyDocumentSource` for `Shared.txt`.
      resolveSharedVerify?.({
        documentId: sharedDoc.id,
        state: 'changed',
        currentFileHash: 'hash-shared-edited',
        fileSizeBytes: 256,
      });

      await vi.waitFor(() => {
        expect(nativeStore.getState().openDocumentIds).toEqual([
          bigDoc.id,
          olderOnlyDoc.id,
          sharedDoc.id,
        ]);
        expect(nativeStore.getState().activeDocumentId).toBe(sharedDoc.id);
      });
      expect(nativeStore.getState().documentSourceStatuses[sharedDoc.id]?.state).toBe('changed');

      await vi.waitFor(async () => {
        const saved = await backend.getWorkspaceSession();
        expect(saved.openDocumentIds).toEqual([bigDoc.id, olderOnlyDoc.id, sharedDoc.id]);
        expect(saved.activeDocumentId).toBe(sharedDoc.id);
      });
    });

    it('reopens the most recently closed tab first, and only once', async () => {
      const first = await openDocument();
      const second = await openDocument();
      state().closeDocument(first);
      state().closeDocument(second);
      expect(state().closedDocumentIds).toEqual([first, second]);

      await state().reopenClosedDocument();
      expect(state().openDocumentIds).toEqual([second]);
      expect(state().activeDocumentId).toBe(second);
      expect(state().closedDocumentIds).toEqual([first]);

      await state().reopenClosedDocument();
      expect(state().openDocumentIds).toEqual([second, first]);
      expect(state().closedDocumentIds).toEqual([]);

      // Nothing is closed any more: the command has nothing to do.
      await state().reopenClosedDocument();
      expect(state().openDocumentIds).toEqual([second, first]);
      expect(state().activeDocumentId).toBe(first);
    });

    it('keeps the closed-tab history bounded to the last 20 tabs', async () => {
      const files = Array.from(
        { length: 21 },
        (_, index) => new File([`text-${index}`], `tab-${index}.txt`, { type: 'text/plain' }),
      );
      await state().dropFiles(files);
      const ids = state().openDocumentIds;
      expect(ids).toHaveLength(21);

      for (const id of ids) state().closeDocument(id);
      expect(state().closedDocumentIds).toHaveLength(20);
      // The oldest close fell off; the newest is what ⇧⌘T reopens first.
      expect(state().closedDocumentIds).not.toContain(ids[0]);
      expect(state().closedDocumentIds.at(-1)).toBe(ids.at(-1));
    });

    it('forgets a closed tab once Open or Recent brings it back', async () => {
      const first = await openDocument();
      await openDocument();
      state().closeDocument(first);
      expect(state().closedDocumentIds).toEqual([first]);

      await state().reopenRecentDocument(first);
      expect(state().closedDocumentIds).toEqual([]);
      expect(state().openDocumentIds).toContain(first);
    });

    it('names the tab a Reopen Closed Tab command would bring back', async () => {
      const first = await openDocument();
      expect(
        selectReopenableDocumentId(
          state().closedDocumentIds,
          state().openDocumentIds,
          state().documents,
        ),
      ).toBeNull();

      state().closeDocument(first);
      expect(
        selectReopenableDocumentId(
          state().closedDocumentIds,
          state().openDocumentIds,
          state().documents,
        ),
      ).toBe(first);

      await state().reopenClosedDocument();
      expect(
        selectReopenableDocumentId(
          state().closedDocumentIds,
          state().openDocumentIds,
          state().documents,
        ),
      ).toBeNull();
    });
  });

  describe('graph edits', () => {
    const twoNodes = async () => {
      const documentId = await openDocument();
      select(documentId);
      await state().excerptSelection();
      state().selectNode(null);
      select(documentId);
      await state().excerptSelection();
      return [state().nodes[0]?.id as string, state().nodes[1]?.id as string] as const;
    };

    it('persists a drag only when committed', async () => {
      const [a] = await twoNodes();
      const spy = vi.spyOn(backend, 'updateNodeLayout');

      state().dragNode(a, 100, 200);
      expect(state().nodes[0]).toMatchObject({ posX: 100, posY: 200 });
      expect(spy).not.toHaveBeenCalled();

      await state().commitNodeLayout(a);
      expect(spy).toHaveBeenCalledWith(a, { posX: 100, posY: 200, isCollapsed: false });
    });

    it('connects and removes cross-links', async () => {
      const [a, b] = await twoNodes();
      await state().connectNodes(a, b);
      const edge = state().edges[0];
      expect(edge).toMatchObject({ sourceNodeId: a, targetNodeId: b });

      await state().removeEdge(edge?.id as string);
      expect(state().edges).toEqual([]);
    });

    it('reports a rejected link without adding an edge', async () => {
      const [a] = await twoNodes();
      await state().connectNodes(a, a);
      expect(state().edges).toEqual([]);
      expect(state().error).toMatch(/itself/);
    });

    it('restores an edge when deleting it fails', async () => {
      const [a, b] = await twoNodes();
      await state().connectNodes(a, b);
      const edge = state().edges[0];
      vi.spyOn(backend, 'deleteEdge').mockRejectedValue(new Error('nope'));

      await state().removeEdge(edge?.id as string);

      expect(state().edges).toEqual([edge]);
      expect(state().error).toBe('nope');
    });

    it('applies card patches returned by the backend', async () => {
      await twoNodes();
      const cardId = state().cards[0]?.id as string;
      await state().updateCard(cardId, { title: 'Renamed', markdownNotes: null, tags: ['x'] });
      expect(state().cards[0]).toMatchObject({ title: 'Renamed', tags: ['x'] });
    });

    it('saves the viewport', async () => {
      const spy = vi.spyOn(backend, 'saveNotebookViewport');
      const viewport = { x: 1, y: 2, zoom: 0.5 };
      await state().saveViewport(viewport);
      expect(state().notebook?.viewport).toEqual(viewport);
      expect(spy).toHaveBeenCalledWith(state().notebook?.id, viewport);
    });
  });

  describe('cursor', () => {
    it('records the last reading position', async () => {
      const documentId = await openDocument();
      state().reportCursor(documentId, txtAnchor);
      expect(state().documents[0]?.lastCursorAnchor).toEqual(txtAnchor);
      expect((await backend.listDocuments())[0]?.lastCursorAnchor).toEqual(txtAnchor);
    });

    it('keeps how far in the reader is, and forgets it for a position without one', async () => {
      const documentId = await openDocument();
      state().reportCursor(documentId, txtAnchor, 0.42);
      expect(state().documents[0]?.lastProgress).toBe(0.42);
      await vi.waitFor(async () =>
        expect((await backend.listDocuments())[0]?.lastProgress).toBe(0.42),
      );

      state().reportCursor(documentId, txtAnchor);
      expect(state().documents[0]?.lastProgress).toBeNull();
      await vi.waitFor(async () =>
        expect((await backend.listDocuments())[0]?.lastProgress).toBeNull(),
      );

      // The memory backend refuses what core refuses.
      await expect(backend.updateDocumentCursor(documentId, txtAnchor, 1.5)).rejects.toMatchObject({
        code: 'invalid_progress',
      });
      await expect(
        backend.updateDocumentCursor(documentId, txtAnchor, Number.NaN),
      ).rejects.toMatchObject({ code: 'invalid_progress' });
    });
  });

  describe('reading preferences', () => {
    it('persists reading preferences and rolls back on validation failure', async () => {
      await state().updateReadingPreferences({
        theme: 'sepia',
        fontFamily: 'sf-pro',
        fontSize: 120,
        margins: 'wide',
        pageWidth: 'full',
        justify: false,
        dimImages: true,
        epubReadingMode: 'paged',
        pageTransition: 'fade',
        wheelSensitivity: 5,
      });
      expect(state().readingPreferences).toMatchObject({
        theme: 'sepia',
        fontFamily: 'sf-pro',
        fontSize: 120,
        margins: 'wide',
        pageWidth: 'full',
        justify: false,
        dimImages: true,
        epubReadingMode: 'paged',
        pageTransition: 'fade',
        wheelSensitivity: 5,
      });

      const reopened = createStudySyncStore(backend);
      await reopened.getState().initialize();
      expect(reopened.getState().readingPreferences).toMatchObject({
        theme: 'sepia',
        fontFamily: 'sf-pro',
        fontSize: 120,
        margins: 'wide',
        pageWidth: 'full',
        justify: false,
        dimImages: true,
        epubReadingMode: 'paged',
        pageTransition: 'fade',
        wheelSensitivity: 5,
      });

      await state().updateReadingPreferences({ pageWidth: 'invalid' as 'full' });
      expect(state().readingPreferences.pageWidth).toBe('full');
      expect(state().error).toMatch(/pageWidth/);

      await state().updateReadingPreferences({ fontSize: 300 });
      expect(state().readingPreferences.fontSize).toBe(120);
      expect(state().error).toMatch(/fontSize/);

      for (const invalidSensitivity of [0, 6]) {
        await state().updateReadingPreferences({ wheelSensitivity: invalidSensitivity });
        expect(state().readingPreferences.wheelSensitivity).toBe(5);
        expect(state().error).toMatch(/wheelSensitivity/);
      }

      // The newer modes are accepted by the backend's validation list too.
      for (const pageTransition of ['curl', 'stack'] as const) {
        await state().updateReadingPreferences({ pageTransition });
        expect(state().readingPreferences.pageTransition).toBe(pageTransition);
        expect((await backend.getReadingPreferences()).pageTransition).toBe(pageTransition);
      }

      // Bilingual view mode persists across reopens and validates strictly (#273, #286).
      expect(state().readingPreferences.epubBilingualView).toBe('both');
      for (const epubBilingualView of ['original', 'translation', 'both'] as const) {
        await state().updateReadingPreferences({ epubBilingualView });
        expect(state().readingPreferences.epubBilingualView).toBe(epubBilingualView);
        expect((await backend.getReadingPreferences()).epubBilingualView).toBe(epubBilingualView);
      }
      await state().updateReadingPreferences({ epubBilingualView: 'translation' });
      const reopenedAfterToggle = createStudySyncStore(backend);
      await reopenedAfterToggle.getState().initialize();
      expect(reopenedAfterToggle.getState().readingPreferences.epubBilingualView).toBe(
        'translation',
      );

      // Rapid consecutive updates (e.g. font size then page width) serialize cleanly
      // so an earlier in-flight write never resets a later choice.
      const firstWrite = state().updateReadingPreferences({ fontSize: 170 });
      const secondWrite = state().updateReadingPreferences({ pageWidth: 'standard' });
      await Promise.all([firstWrite, secondWrite]);
      expect(state().readingPreferences).toMatchObject({
        fontSize: 170,
        pageWidth: 'standard',
      });
      expect(await backend.getReadingPreferences()).toMatchObject({
        fontSize: 170,
        pageWidth: 'standard',
      });
    });
  });

  describe('bookmarks', () => {
    it('adds, deduplicates, toggles, jumps to, and persists bookmarks without creating cards or annotations', async () => {
      const documentId = await openDocument();
      const firstAnchor = {
        format: 'pdf' as const,
        pageIndex: 2,
        rects: [{ x: 0, y: 0.1, width: 1, height: 0.01 }],
      };
      const secondAnchor = {
        format: 'pdf' as const,
        pageIndex: 4,
        rects: [{ x: 0, y: 0.2, width: 1, height: 0.01 }],
      };

      const created = await state().addBookmark(documentId, firstAnchor, 'Page 3 · Introduction');
      expect(created).toMatchObject({
        documentId,
        anchor: firstAnchor,
        label: 'Page 3 · Introduction',
      });
      expect(selectBookmarks(state().bookmarks, documentId)).toHaveLength(1);
      expect(state().annotations).toEqual([]);
      expect(state().cards).toEqual([]);
      expect(state().nodes).toEqual([]);

      // Adding a bookmark at the same location updates the existing entry in place.
      const deduped = await state().addBookmark(documentId, firstAnchor, 'Page 3 · Updated');
      expect(deduped?.id).toBe(created?.id);
      expect(selectBookmarks(state().bookmarks, documentId)).toEqual([
        expect.objectContaining({ id: created?.id, label: 'Page 3 · Updated' }),
      ]);

      await state().toggleBookmark(documentId, secondAnchor, 'Page 5');
      expect(selectBookmarks(state().bookmarks, documentId)).toHaveLength(2);

      // Jumping to a bookmark activates the document and emits a jumpRequest.
      state().jumpToBookmark(created?.id as string);
      expect(state().jumpRequest).toMatchObject({
        documentId,
        annotationId: created?.id as string,
        anchor: firstAnchor,
      });

      // Bookmarks persist across store re-initialization.
      const reopened = createStudySyncStore(backend);
      await reopened.getState().initialize();
      expect(selectBookmarks(reopened.getState().bookmarks, documentId)).toHaveLength(2);

      // Toggling an existing bookmark removes it.
      await state().toggleBookmark(documentId, firstAnchor);
      expect(selectBookmarks(state().bookmarks, documentId)).toHaveLength(1);
    });

    it('restores a bookmark when deleting it fails', async () => {
      const documentId = await openDocument();
      const created = await state().addBookmark(
        documentId,
        pdfAnchor as ReaderSelection['anchor'],
        'Page 3',
      );
      vi.spyOn(backend, 'deleteBookmark').mockRejectedValue(new Error('delete failed'));

      await state().removeBookmark(created?.id as string);

      expect(selectBookmarks(state().bookmarks, documentId)).toHaveLength(1);
      expect(state().error).toBe('delete failed');
    });
  });

  describe('independent annotations', () => {
    it('creates highlights and notes without MindMap cards/nodes, edits note/color, deletes with shared-card preservation, and undoes deletion', async () => {
      const documentId = await openDocument();
      select(documentId, 'independent highlight text');

      const created = await state().createAnnotationFromSelection({
        color: '#86efac',
        note: 'Key definition',
      });
      expect(created).toMatchObject({
        documentId,
        excerptText: 'independent highlight text',
        color: '#86efac',
        note: 'Key definition',
      });
      expect(selectDocumentAnnotations(state().annotations, documentId)).toHaveLength(1);
      expect(state().cards).toEqual([]);
      expect(state().nodes).toEqual([]);
      expect(state().selection).toBeNull();

      await state().updateAnnotation(created?.id as string, {
        color: '#93c5fd',
        note: 'Updated note text',
      });
      expect(selectDocumentAnnotations(state().annotations, documentId)[0]).toMatchObject({
        color: '#93c5fd',
        note: 'Updated note text',
      });

      state().jumpToAnnotation(created?.id as string);
      expect(state().jumpRequest).toMatchObject({
        documentId,
        annotationId: created?.id as string,
        anchor: pdfAnchor,
      });

      // Excerpt a second selection into the MindMap, then delete its shared annotation:
      // the card and MindMap node must remain intact while the annotation is removed.
      select(documentId, 'shared card excerpt');
      await state().excerptSelection();
      expect(state().cards).toHaveLength(1);
      expect(state().nodes).toHaveLength(1);
      const sharedAnnotationId = state().cards[0]?.annotationIds[0] as string;

      await state().removeAnnotation(sharedAnnotationId);
      expect(state().annotations.some((item) => item.id === sharedAnnotationId)).toBe(false);
      expect(state().cards).toHaveLength(1);
      expect(state().cards[0]?.annotationIds).toEqual([]);
      expect(state().nodes).toHaveLength(1);
      expect(state().deletedAnnotationHistory).toHaveLength(1);

      // Delete the independent annotation and undo both deletions in the current session.
      await state().removeAnnotation(created?.id as string);
      expect(selectDocumentAnnotations(state().annotations, documentId)).toHaveLength(0);

      const restoredIndependent = await state().undoRemoveAnnotation();
      expect(restoredIndependent).toMatchObject({
        documentId,
        excerptText: 'independent highlight text',
        color: '#93c5fd',
        note: 'Updated note text',
      });
      expect(selectDocumentAnnotations(state().annotations, documentId)).toHaveLength(1);
    });

    // #97: Undo must give back the card's source, not a new, unlinked highlight.
    it('relinks a card to its source when a deleted excerpt is undone', async () => {
      const documentId = await openDocument();
      select(documentId, 'card source');
      await state().excerptSelection();
      const card = state().cards[0];
      const node = state().nodes[0];
      const annotationId = card?.annotationIds[0] as string;

      await state().removeAnnotation(annotationId);
      expect(state().cards[0]?.annotationIds).toEqual([]);

      const restored = await state().undoRemoveAnnotation();
      expect(restored?.id).toBe(annotationId);
      expect(state().annotations.map((annotation) => annotation.id)).toEqual([annotationId]);
      expect(state().cards).toEqual([card]);
      expect(state().deletedAnnotationHistory).toEqual([]);

      state().jumpToNode(node?.id as string);
      expect(state().jumpRequest).toMatchObject({ documentId, annotationId, anchor: pdfAnchor });

      // The link is in the backend too, not just in memory.
      const reopened = createStudySyncStore(backend);
      await reopened.getState().initialize();
      expect(reopened.getState().cards[0]?.annotationIds).toEqual([annotationId]);
      expect(reopened.getState().annotations.map((annotation) => annotation.id)).toEqual([
        annotationId,
      ]);
    });

    it('restores an area capture with its image', async () => {
      const documentId = await openDocument();
      state().setSelection({
        documentId,
        anchor: pdfAnchor as ReaderSelection['anchor'],
        text: '',
        imagePng: 'iVBORw0KGgo=',
      });
      await state().excerptSelection();
      const annotation = state().annotations[0] as Annotation;
      const image = await state().captureUrl(annotation.id);
      expect(image).not.toBeNull();

      await state().removeAnnotation(annotation.id);
      await state().undoRemoveAnnotation();

      expect(state().annotations).toEqual([annotation]);
      expect(state().cards[0]?.annotationIds).toEqual([annotation.id]);
      expect(await state().captureUrl(annotation.id)).toBe(image);
    });

    it('waits for a delete to reach the backend before undoing it', async () => {
      const documentId = await openDocument();
      select(documentId);
      await state().excerptSelection();
      const annotationId = state().annotations[0]?.id as string;

      let finishDelete = () => {};
      const deleteAnnotation = backend.deleteAnnotation.bind(backend);
      vi.spyOn(backend, 'deleteAnnotation').mockImplementation(
        (id) =>
          new Promise<void>((resolve, reject) => {
            finishDelete = () => void deleteAnnotation(id).then(resolve, reject);
          }),
      );
      const restoreAnnotation = vi.spyOn(backend, 'restoreAnnotation');

      const removing = state().removeAnnotation(annotationId);
      const undoing = state().undoRemoveAnnotation();
      await Promise.resolve();
      expect(restoreAnnotation).not.toHaveBeenCalled();

      finishDelete();
      await Promise.all([removing, undoing]);
      expect(restoreAnnotation).toHaveBeenCalledWith(annotationId);
      expect(state().cards[0]?.annotationIds).toEqual([annotationId]);
      expect(state().error).toBeNull();
    });

    it('does not restore a delete that failed and was rolled back', async () => {
      const documentId = await openDocument();
      select(documentId);
      await state().excerptSelection();
      const annotationId = state().annotations[0]?.id as string;
      vi.spyOn(backend, 'deleteAnnotation').mockRejectedValueOnce(new Error('disk full'));
      const restoreAnnotation = vi.spyOn(backend, 'restoreAnnotation');

      const removing = state().removeAnnotation(annotationId);
      const undone = await state().undoRemoveAnnotation();
      await removing;

      expect(undone).toBeNull();
      expect(restoreAnnotation).not.toHaveBeenCalled();
      expect(state().annotations.map((annotation) => annotation.id)).toEqual([annotationId]);
      expect(state().cards[0]?.annotationIds).toEqual([annotationId]);
    });

    it('keeps restored card links when an in-flight card edit finishes after Undo', async () => {
      const documentId = await openDocument();
      select(documentId, 'card source');
      await state().excerptSelection();
      const cardId = state().cards[0]?.id as string;
      const annotationId = state().cards[0]?.annotationIds[0] as string;

      await state().removeAnnotation(annotationId);
      expect(state().cards[0]?.annotationIds).toEqual([]);

      let finishCardUpdate = () => {};
      const realUpdateCard = backend.updateCard.bind(backend);
      vi.spyOn(backend, 'updateCard').mockImplementation(
        (id, patch) =>
          new Promise((resolve, reject) => {
            // Execute against backend now (while annotation is still soft-deleted so the
            // returned card has `annotationIds: []`), then delay delivery until after Undo.
            const pending = realUpdateCard(id, patch);
            finishCardUpdate = () => void pending.then(resolve, reject);
          }),
      );

      const updating = state().updateCard(cardId, {
        title: 'Renamed while deleted',
        markdownNotes: null,
        tags: null,
      });
      await state().undoRemoveAnnotation();
      expect(state().cards[0]?.annotationIds).toEqual([annotationId]);

      finishCardUpdate();
      await updating;
      expect(state().cards[0]).toMatchObject({
        id: cardId,
        title: 'Renamed while deleted',
        annotationIds: [annotationId],
      });
    });

    it('preserves concurrent card edits when a failed delete rolls back', async () => {
      const documentId = await openDocument();
      select(documentId, 'card source');
      await state().excerptSelection();
      const cardId = state().cards[0]?.id as string;
      const annotationId = state().cards[0]?.annotationIds[0] as string;

      let rejectDelete: (error: Error) => void = () => {};
      vi.spyOn(backend, 'deleteAnnotation').mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectDelete = reject;
          }),
      );

      const removing = state().removeAnnotation(annotationId);
      await state().updateCard(cardId, {
        title: 'Edited during delete',
        markdownNotes: null,
        tags: null,
      });
      rejectDelete(new Error('disk full'));
      await removing;

      expect(state().cards[0]).toMatchObject({
        id: cardId,
        title: 'Edited during delete',
        annotationIds: [annotationId],
      });
    });
  });

  describe('recent documents and workspace session restoration', () => {
    it('orders recent documents by lastOpenedAt and reopens closed recent documents', async () => {
      const firstId = await openDocument();
      const secondId = await openDocument();
      expect(state().openDocumentIds).toEqual([firstId, secondId]);
      expect(state().activeDocumentId).toBe(secondId);

      // Record cursor on first document and close both tabs.
      state().reportCursor(firstId, txtAnchor);
      state().closeDocument(firstId);
      state().closeDocument(secondId);
      expect(state().openDocumentIds).toEqual([]);
      expect(state().activeDocumentId).toBeNull();

      // Reopen first document from the recent list: it moves to the top of recent documents and preserves cursor.
      await state().reopenRecentDocument(firstId);
      expect(state().openDocumentIds).toEqual([firstId]);
      expect(state().activeDocumentId).toBe(firstId);
      const recent = selectRecentDocuments(state().documents);
      expect(recent[0]?.id).toBe(firstId);
      expect(recent[0]?.lastCursorAnchor).toEqual(txtAnchor);
      expect(recent[0]?.lastOpenedAt).toBeTruthy();
    });

    it('hides documents from selectRecentDocuments while preserving records and restores on reopen', async () => {
      const firstId = await openDocument();
      const secondId = await openDocument();
      await state().addBookmark(firstId, pdfAnchor as ReaderSelection['anchor'], 'Keep me');
      state().closeDocument(firstId);

      await state().hideRecentDocument(firstId);
      // Hidden document remains in `documents` and keeps its bookmarks, but disappears from Recent.
      expect(state().documents.some((doc) => doc.id === firstId)).toBe(true);
      expect(state().bookmarks.some((bm) => bm.documentId === firstId)).toBe(true);
      expect(selectRecentDocuments(state().documents).map((doc) => doc.id)).toEqual([secondId]);

      // Reopening restores it to Recent.
      await state().reopenRecentDocument(firstId);
      expect(selectRecentDocuments(state().documents).map((doc) => doc.id)).toEqual([
        firstId,
        secondId,
      ]);
    });

    it('reports metadata displayTitle, skips redundant writes, and ignores backend errors (#129)', async () => {
      const docId = await openDocument();
      const fileHash = state().documents.find((d) => d.id === docId)!.fileHash;
      const spy = vi.spyOn(backend, 'setDocumentDisplayTitle');

      await state().reportDocumentTitle(docId, 'Pride and Prejudice', fileHash);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(state().documents.find((d) => d.id === docId)?.displayTitle).toBe(
        'Pride and Prejudice',
      );

      // Identical displayTitle is a no-op.
      await state().reportDocumentTitle(docId, 'Pride and Prejudice', fileHash);
      expect(spy).toHaveBeenCalledTimes(1);

      // Mismatched expectedFileHash is a no-op.
      await state().reportDocumentTitle(docId, 'Stale Hash Title', 'wrong-hash');
      expect(spy).toHaveBeenCalledTimes(1);

      // Unknown document id is a no-op.
      await state().reportDocumentTitle('missing-doc', 'Ignored', 'any-hash');
      expect(spy).toHaveBeenCalledTimes(1);

      // Persistence errors do not populate `state.error`.
      spy.mockRejectedValueOnce(new Error('disk full'));
      await state().reportDocumentTitle(docId, 'New Title', fileHash);
      expect(state().error).toBeNull();
      expect(state().documents.find((d) => d.id === docId)?.displayTitle).toBe(
        'Pride and Prejudice',
      );
      spy.mockRestore();
    });

    it('ignores a stale reportDocumentTitle response that committed before relinkDocument changed the source (#129)', async () => {
      const customBackend = createMemoryBackend({
        library: {
          '/t/old-name.txt': new TextEncoder().encode('old content'),
          '/t/new-name.txt': new TextEncoder().encode('new content'),
        },
      });
      const customStore = createStudySyncStore(customBackend);
      await customStore.getState().initialize();
      await customStore.getState().openDocument();
      const docId = customStore.getState().activeDocumentId as string;
      const oldHash = customStore.getState().documents.find((d) => d.id === docId)!.fileHash;

      const originalSetTitle = customBackend.setDocumentDisplayTitle.bind(customBackend);
      let releaseTitle!: () => void;
      const titleGate = new Promise<void>((resolve) => {
        releaseTitle = resolve;
      });
      let committed = false;
      const titleSpy = vi
        .spyOn(customBackend, 'setDocumentDisplayTitle')
        .mockImplementationOnce(async (id, title, expectedHash) => {
          const updated = await originalSetTitle(id, title, expectedHash);
          committed = true;
          await titleGate;
          return updated;
        });

      const reportPromise = customStore
        .getState()
        .reportDocumentTitle(docId, 'Old Embedded Title', oldHash);
      await vi.waitFor(() => expect(committed).toBe(true));

      const relinked = await customStore.getState().relinkDocument(docId, false);
      expect(relinked?.contentChanged).toBe(true);
      expect(relinked?.document.fileHash).not.toBe(oldHash);

      releaseTitle();
      await reportPromise;

      const afterStoreDoc = customStore.getState().documents.find((d) => d.id === docId)!;
      expect(afterStoreDoc.displayTitle).toBeNull();
      expect(documentDisplayName(afterStoreDoc)).toBe('new-name');
      expect(
        (await customBackend.listDocuments()).find((d) => d.id === docId)?.displayTitle,
      ).toBeNull();

      const restarted = createStudySyncStore(customBackend);
      await restarted.getState().initialize();
      const restartedDoc = restarted.getState().documents.find((d) => d.id === docId)!;
      expect(restartedDoc.displayTitle).toBeNull();
      expect(documentDisplayName(restartedDoc)).toBe('new-name');
      titleSpy.mockRestore();
    });

    it('rejects a delayed reportDocumentTitle request that executes after relinkDocument changed the source (#129)', async () => {
      const customBackend = createMemoryBackend({
        library: {
          '/t/old-name.txt': new TextEncoder().encode('old content'),
          '/t/new-name.txt': new TextEncoder().encode('new content'),
        },
      });
      const customStore = createStudySyncStore(customBackend);
      await customStore.getState().initialize();
      await customStore.getState().openDocument();
      const docId = customStore.getState().activeDocumentId as string;
      const oldHash = customStore.getState().documents.find((d) => d.id === docId)!.fileHash;

      const originalSetTitle = customBackend.setDocumentDisplayTitle.bind(customBackend);
      let releaseTitle!: () => void;
      const titleGate = new Promise<void>((resolve) => {
        releaseTitle = resolve;
      });
      const titleSpy = vi
        .spyOn(customBackend, 'setDocumentDisplayTitle')
        .mockImplementationOnce(async (id, title, expectedHash) => {
          await titleGate;
          return originalSetTitle(id, title, expectedHash);
        });

      const reportPromise = customStore
        .getState()
        .reportDocumentTitle(docId, 'Old Embedded Title', oldHash);
      await vi.waitFor(() => expect(titleSpy).toHaveBeenCalledTimes(1));

      const relinked = await customStore.getState().relinkDocument(docId, false);
      expect(relinked?.contentChanged).toBe(true);
      expect(relinked?.document.fileHash).not.toBe(oldHash);

      releaseTitle();
      await reportPromise;

      const rejectedResult = await titleSpy.mock.results[0]!.value;
      expect(rejectedResult).toBeNull();

      const afterStoreDoc = customStore.getState().documents.find((d) => d.id === docId)!;
      expect(afterStoreDoc.displayTitle).toBeNull();
      expect(documentDisplayName(afterStoreDoc)).toBe('new-name');
      expect(
        (await customBackend.listDocuments()).find((d) => d.id === docId)?.displayTitle,
      ).toBeNull();

      const restarted = createStudySyncStore(customBackend);
      await restarted.getState().initialize();
      const restartedDoc = restarted.getState().documents.find((d) => d.id === docId)!;
      expect(restartedDoc.displayTitle).toBeNull();
      expect(documentDisplayName(restartedDoc)).toBe('new-name');
      titleSpy.mockRestore();
    });

    it('keeps locationLabel on same-hash rename and clears active + undoable labels immediately on content-changing relink (#125)', async () => {
      const originalBytes = new TextEncoder().encode('Old chapter\nLine one\n');
      const revisedBytes = new TextEncoder().encode('Revised content without old chapter.\n');
      const customBackend = createMemoryBackend({
        library: {
          '/t/original.txt': originalBytes,
          '/t/renamed.txt': originalBytes,
          '/t/revised.txt': revisedBytes,
        },
      });
      const customStore = createStudySyncStore(customBackend);
      await customStore.getState().initialize();
      await customStore.getState().openDocument();
      const docId = customStore.getState().activeDocumentId as string;

      customStore.getState().setSelection({
        documentId: docId,
        anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 11, lineIndex: 0 },
        text: 'Old chapter',
        imagePng: null,
        locationLabel: 'Old chapter · Line 1',
      });
      await customStore.getState().excerptSelection();
      const activeAnnId = customStore.getState().annotations[0]!.id;

      customStore.getState().setSelection({
        documentId: docId,
        anchor: { format: 'txt', startByteOffset: 12, endByteOffset: 20, lineIndex: 1 },
        text: 'Line one',
        imagePng: null,
        locationLabel: 'Old chapter · Line 2',
      });
      await customStore.getState().excerptSelection();
      const deletedAnnId = customStore.getState().annotations[1]!.id;
      await customStore.getState().removeAnnotation(deletedAnnId);

      // Same-hash relink (rename) keeps locationLabel intact.
      const renamed = await customStore.getState().relinkDocument(docId, false);
      expect(renamed?.contentChanged).toBe(false);
      expect(
        customStore.getState().annotations.find((a) => a.id === activeAnnId)?.locationLabel,
      ).toBe('Old chapter · Line 1');

      // Content-changing relink clears locationLabel immediately in live state and undo history.
      const revised = await customStore.getState().relinkDocument(docId, false);
      expect(revised?.contentChanged).toBe(true);
      expect(
        customStore.getState().annotations.find((a) => a.id === activeAnnId)?.locationLabel,
      ).toBeNull();
      expect(
        customStore.getState().deletedAnnotationHistory[0]?.annotation.locationLabel,
      ).toBeNull();

      // Undoing the deleted annotation restores it with locationLabel cleared.
      await customStore.getState().undoRemoveAnnotation();
      expect(
        customStore.getState().annotations.find((a) => a.id === deletedAnnId)?.locationLabel,
      ).toBeNull();

      // Reopening the workspace keeps both annotations cleared to document-title-only attribution.
      const reopened = createStudySyncStore(customBackend);
      await reopened.getState().initialize();
      expect(
        reopened.getState().annotations.find((a) => a.id === activeAnnId)?.locationLabel,
      ).toBeNull();
      expect(
        reopened.getState().annotations.find((a) => a.id === deletedAnnId)?.locationLabel,
      ).toBeNull();
    });

    it('reconciles late excerpt response arriving after content-changing relink, and rejects stale excerpt submitted after relink (#125)', async () => {
      const originalBytes = new TextEncoder().encode('Old chapter\nLine one\n');
      const revisedBytes = new TextEncoder().encode('Completely rewritten document.\n');

      // Order 1: old excerpt commits in backend BEFORE relink, but its response arrives AFTER relink.
      {
        const customBackend = createMemoryBackend({
          library: {
            '/t/original.txt': originalBytes,
            '/t/revised.txt': revisedBytes,
          },
        });
        const customStore = createStudySyncStore(customBackend);
        await customStore.getState().initialize();
        await customStore.getState().openDocument();
        const docId = customStore.getState().activeDocumentId as string;
        const oldHash = customStore.getState().documents.find((d) => d.id === docId)!.fileHash;

        const origCreateExcerpt = customBackend.createExcerpt.bind(customBackend);
        let releaseExcerptResponse!: () => void;
        let excerptCommitted!: () => void;
        const excerptCommittedPromise = new Promise<void>((resolve) => {
          excerptCommitted = resolve;
        });
        const responseGate = new Promise<void>((resolve) => {
          releaseExcerptResponse = resolve;
        });
        const excerptSpy = vi
          .spyOn(customBackend, 'createExcerpt')
          .mockImplementationOnce(async (input) => {
            const result = await origCreateExcerpt(input);
            excerptCommitted();
            await responseGate;
            return result;
          });

        customStore.getState().setSelection({
          documentId: docId,
          anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 11, lineIndex: 0 },
          text: 'Old chapter',
          imagePng: null,
          locationLabel: 'Old chapter · Line 1',
          sourceFileHash: oldHash,
        });
        const excerptPromise = customStore.getState().excerptSelection();
        await excerptCommittedPromise;

        // Relink commits and completes in UI before the excerpt response returns.
        const relinked = await customStore.getState().relinkDocument(docId, false);
        expect(relinked?.contentChanged).toBe(true);

        // Now deliver the late excerpt response (whose snapshot still carried the old locationLabel).
        releaseExcerptResponse();
        await excerptPromise;
        excerptSpy.mockRestore();

        // Live store state and reloaded workspace must both have locationLabel === null.
        expect(customStore.getState().annotations).toHaveLength(1);
        expect(customStore.getState().annotations[0]?.locationLabel).toBeNull();
        const reopened = createStudySyncStore(customBackend);
        await reopened.getState().initialize();
        expect(reopened.getState().annotations).toHaveLength(1);
        expect(reopened.getState().annotations[0]?.locationLabel).toBeNull();
      }

      // Order 2: relink commits in backend BEFORE the old excerpt reaches backend -> backend rejects it.
      {
        const customBackend = createMemoryBackend({
          library: {
            '/t/original.txt': originalBytes,
            '/t/revised.txt': revisedBytes,
          },
        });
        const customStore = createStudySyncStore(customBackend);
        await customStore.getState().initialize();
        await customStore.getState().openDocument();
        const docId = customStore.getState().activeDocumentId as string;
        const oldHash = customStore.getState().documents.find((d) => d.id === docId)!.fileHash;

        const origCreateExcerpt = customBackend.createExcerpt.bind(customBackend);
        let allowExcerptWrite!: () => void;
        let excerptStarted!: () => void;
        const excerptStartedPromise = new Promise<void>((resolve) => {
          excerptStarted = resolve;
        });
        const writeGate = new Promise<void>((resolve) => {
          allowExcerptWrite = resolve;
        });
        const excerptSpy = vi
          .spyOn(customBackend, 'createExcerpt')
          .mockImplementationOnce(async (input) => {
            excerptStarted();
            await writeGate;
            return origCreateExcerpt(input);
          });

        customStore.getState().setSelection({
          documentId: docId,
          anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 11, lineIndex: 0 },
          text: 'Old chapter',
          imagePng: null,
          locationLabel: 'Old chapter · Line 1',
          sourceFileHash: oldHash,
        });
        const excerptPromise = customStore.getState().excerptSelection();
        await excerptStartedPromise;

        // Relink commits first, changing the document hash in backend.
        const relinked = await customStore.getState().relinkDocument(docId, false);
        expect(relinked?.contentChanged).toBe(true);

        // Now let the stale excerpt reach backend; expectedFileHash mismatch rejects it.
        allowExcerptWrite();
        await excerptPromise;
        excerptSpy.mockRestore();

        expect(customStore.getState().annotations).toHaveLength(0);
        expect(customStore.getState().cards).toHaveLength(0);
        const reopened = createStudySyncStore(customBackend);
        await reopened.getState().initialize();
        expect(reopened.getState().annotations).toHaveLength(0);
      }

      // Order 3: same-hash relink (rename) overlapping with excerpt still succeeds and preserves locationLabel.
      {
        const customBackend = createMemoryBackend({
          library: {
            '/t/original.txt': originalBytes,
            '/t/renamed.txt': originalBytes,
          },
        });
        const customStore = createStudySyncStore(customBackend);
        await customStore.getState().initialize();
        await customStore.getState().openDocument();
        const docId = customStore.getState().activeDocumentId as string;
        const hash = customStore.getState().documents.find((d) => d.id === docId)!.fileHash;

        const origCreateExcerpt = customBackend.createExcerpt.bind(customBackend);
        let releaseExcerptResponse!: () => void;
        let excerptCommitted!: () => void;
        const excerptCommittedPromise = new Promise<void>((resolve) => {
          excerptCommitted = resolve;
        });
        const responseGate = new Promise<void>((resolve) => {
          releaseExcerptResponse = resolve;
        });
        vi.spyOn(customBackend, 'createExcerpt').mockImplementationOnce(async (input) => {
          const result = await origCreateExcerpt(input);
          excerptCommitted();
          await responseGate;
          return result;
        });

        customStore.getState().setSelection({
          documentId: docId,
          anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 11, lineIndex: 0 },
          text: 'Old chapter',
          imagePng: null,
          locationLabel: 'Old chapter · Line 1',
          sourceFileHash: hash,
        });
        const excerptPromise = customStore.getState().excerptSelection();
        await excerptCommittedPromise;

        const renamed = await customStore.getState().relinkDocument(docId, false);
        expect(renamed?.contentChanged).toBe(false);
        releaseExcerptResponse();
        await excerptPromise;

        expect(customStore.getState().annotations[0]?.locationLabel).toBe('Old chapter · Line 1');
        const reopened = createStudySyncStore(customBackend);
        await reopened.getState().initialize();
        expect(reopened.getState().annotations[0]?.locationLabel).toBe('Old chapter · Line 1');
      }
    });

    it('reconciles late updateAnnotation, createAnnotation, and undoRemoveAnnotation responses after content-changing relink (#125)', async () => {
      const originalBytes = new TextEncoder().encode('Old chapter\nLine one\nLine two\n');
      const revisedBytes = new TextEncoder().encode('Revised file.\n');
      const customBackend = createMemoryBackend({
        library: {
          '/t/original.txt': originalBytes,
          '/t/revised.txt': revisedBytes,
        },
      });
      const customStore = createStudySyncStore(customBackend);
      await customStore.getState().initialize();
      await customStore.getState().openDocument();
      const docId = customStore.getState().activeDocumentId as string;
      const oldHash = customStore.getState().documents.find((d) => d.id === docId)!.fileHash;

      // Seed two annotations: one to update, one to delete+undo.
      customStore.getState().setSelection({
        documentId: docId,
        anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 11, lineIndex: 0 },
        text: 'Old chapter',
        imagePng: null,
        locationLabel: 'Old chapter · Line 1',
        sourceFileHash: oldHash,
      });
      const toUpdate = (await customStore.getState().createAnnotationFromSelection())!;

      customStore.getState().setSelection({
        documentId: docId,
        anchor: { format: 'txt', startByteOffset: 12, endByteOffset: 20, lineIndex: 1 },
        text: 'Line one',
        imagePng: null,
        locationLabel: 'Old chapter · Line 2',
        sourceFileHash: oldHash,
      });
      const toUndo = (await customStore.getState().createAnnotationFromSelection())!;
      await customStore.getState().removeAnnotation(toUndo.id);

      // Hold responses for updateAnnotation, restoreAnnotation, and a new createAnnotation until after relink.
      const origUpdate = customBackend.updateAnnotation.bind(customBackend);
      const origRestore = customBackend.restoreAnnotation.bind(customBackend);
      const origCreate = customBackend.createAnnotation.bind(customBackend);
      let releaseAll!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseAll = resolve;
      });
      let updateCommitted!: () => void;
      let restoreCommitted!: () => void;
      let createCommitted!: () => void;
      const allCommitted = Promise.all([
        new Promise<void>((r) => {
          updateCommitted = r;
        }),
        new Promise<void>((r) => {
          restoreCommitted = r;
        }),
        new Promise<void>((r) => {
          createCommitted = r;
        }),
      ]);

      vi.spyOn(customBackend, 'updateAnnotation').mockImplementationOnce(async (id, patch) => {
        const res = await origUpdate(id, patch);
        updateCommitted();
        await gate;
        return res;
      });
      vi.spyOn(customBackend, 'restoreAnnotation').mockImplementationOnce(async (id) => {
        const res = await origRestore(id);
        restoreCommitted();
        await gate;
        return res;
      });
      vi.spyOn(customBackend, 'createAnnotation').mockImplementationOnce(async (input) => {
        const res = await origCreate(input);
        createCommitted();
        await gate;
        return res;
      });

      customStore.getState().setSelection({
        documentId: docId,
        anchor: { format: 'txt', startByteOffset: 21, endByteOffset: 29, lineIndex: 2 },
        text: 'Line two',
        imagePng: null,
        locationLabel: 'Old chapter · Line 3',
        sourceFileHash: oldHash,
      });

      const updatePromise = customStore
        .getState()
        .updateAnnotation(toUpdate.id, { note: 'kept note', color: null });
      const undoPromise = customStore.getState().undoRemoveAnnotation();
      const createPromise = customStore.getState().createAnnotationFromSelection();
      await allCommitted;

      // Content-changing relink commits in backend and clears all location labels.
      const relinked = await customStore.getState().relinkDocument(docId, false);
      expect(relinked?.contentChanged).toBe(true);

      // Deliver all three late responses.
      releaseAll();
      const [, , createdLate] = await Promise.all([updatePromise, undoPromise, createPromise]);
      expect(createdLate?.locationLabel).toBeNull();

      // Every annotation in live state has locationLabel: null while preserving the note edit.
      const liveAnnotations = customStore.getState().annotations;
      expect(liveAnnotations).toHaveLength(3);
      expect(liveAnnotations.find((a) => a.id === toUpdate.id)?.note).toBe('kept note');
      for (const ann of liveAnnotations) {
        expect(ann.locationLabel).toBeNull();
      }

      // Reloaded workspace agrees.
      const reopened = createStudySyncStore(customBackend);
      await reopened.getState().initialize();
      expect(reopened.getState().annotations).toHaveLength(3);
      for (const ann of reopened.getState().annotations) {
        expect(ann.locationLabel).toBeNull();
      }
    });

    it('never writes stale locationLabel when excerpt/annotation/update/undo and content-changing relink resolve in the same turn (#125)', async () => {
      // 1) Excerpt + content-changing relink delivered synchronously in the same turn.
      {
        const originalBytes = new TextEncoder().encode('Old chapter\nLine one\n');
        const revisedBytes = new TextEncoder().encode('Completely revised content.\n');
        const customBackend = createMemoryBackend({
          library: {
            '/t/original.txt': originalBytes,
            '/t/revised.txt': revisedBytes,
          },
        });
        const customStore = createStudySyncStore(customBackend);
        await customStore.getState().initialize();
        await customStore.getState().openDocument();
        const docId = customStore.getState().activeDocumentId as string;
        const oldHash = customStore.getState().documents.find((d) => d.id === docId)!.fileHash;

        const origCreateExcerpt = customBackend.createExcerpt.bind(customBackend);
        const origRelink = customBackend.relinkDocument.bind(customBackend);
        let releaseExcerpt!: () => void;
        let releaseRelink!: () => void;
        let excerptCommitted!: () => void;
        let relinkCommitted!: () => void;
        const excerptGate = new Promise<void>((r) => {
          releaseExcerpt = r;
        });
        const relinkGate = new Promise<void>((r) => {
          releaseRelink = r;
        });
        const waitExcerptCommitted = new Promise<void>((r) => {
          excerptCommitted = r;
        });
        const waitRelinkCommitted = new Promise<void>((r) => {
          relinkCommitted = r;
        });

        vi.spyOn(customBackend, 'createExcerpt').mockImplementationOnce(async (input) => {
          const result = await origCreateExcerpt(input);
          excerptCommitted();
          await excerptGate;
          return result;
        });
        vi.spyOn(customBackend, 'relinkDocument').mockImplementationOnce(
          async (id, confirmInPlace) => {
            const result = await origRelink(id, confirmInPlace);
            relinkCommitted();
            await relinkGate;
            return result;
          },
        );

        // Track every store transition after the document hash changes: stale label must never appear.
        let sawStaleLabelAfterHashChange = false;
        const unsubscribe = customStore.subscribe((next) => {
          const doc = next.documents.find((d) => d.id === docId);
          if (doc && doc.fileHash !== oldHash) {
            if (next.annotations.some((ann) => ann.locationLabel !== null)) {
              sawStaleLabelAfterHashChange = true;
            }
          }
        });

        customStore.getState().setSelection({
          documentId: docId,
          anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 11, lineIndex: 0 },
          text: 'Old chapter',
          imagePng: null,
          locationLabel: 'Old chapter · Line 1',
          sourceFileHash: oldHash,
        });

        // Commit excerpt in backend first, then commit content-changing relink in backend.
        const excerptPromise = customStore.getState().excerptSelection();
        await waitExcerptCommitted;
        const relinkPromise = customStore.getState().relinkDocument(docId, false);
        await waitRelinkCommitted;

        // Deliver excerpt response THEN relink response in the exact same turn.
        releaseExcerpt();
        releaseRelink();
        const [, relinked] = await Promise.all([excerptPromise, relinkPromise]);
        unsubscribe();

        expect(relinked?.contentChanged).toBe(true);
        expect(sawStaleLabelAfterHashChange).toBe(false);
        expect(customStore.getState().annotations).toHaveLength(1);
        expect(customStore.getState().annotations[0]?.locationLabel).toBeNull();

        const reopened = createStudySyncStore(customBackend);
        await reopened.getState().initialize();
        expect(reopened.getState().annotations).toHaveLength(1);
        expect(reopened.getState().annotations[0]?.locationLabel).toBeNull();
      }

      // 2) Standalone createAnnotation, updateAnnotation, and undoRemoveAnnotation delivered
      // in the same turn right ahead of content-changing relink.
      {
        const originalBytes = new TextEncoder().encode('Old chapter\nLine one\nLine two\n');
        const revisedBytes = new TextEncoder().encode('Revised file.\n');
        const customBackend = createMemoryBackend({
          library: {
            '/t/original.txt': originalBytes,
            '/t/revised.txt': revisedBytes,
          },
        });
        const customStore = createStudySyncStore(customBackend);
        await customStore.getState().initialize();
        await customStore.getState().openDocument();
        const docId = customStore.getState().activeDocumentId as string;
        const oldHash = customStore.getState().documents.find((d) => d.id === docId)!.fileHash;

        customStore.getState().setSelection({
          documentId: docId,
          anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 11, lineIndex: 0 },
          text: 'Old chapter',
          imagePng: null,
          locationLabel: 'Old chapter · Line 1',
          sourceFileHash: oldHash,
        });
        const toUpdate = (await customStore.getState().createAnnotationFromSelection())!;

        customStore.getState().setSelection({
          documentId: docId,
          anchor: { format: 'txt', startByteOffset: 12, endByteOffset: 20, lineIndex: 1 },
          text: 'Line one',
          imagePng: null,
          locationLabel: 'Old chapter · Line 2',
          sourceFileHash: oldHash,
        });
        const toUndo = (await customStore.getState().createAnnotationFromSelection())!;
        await customStore.getState().removeAnnotation(toUndo.id);

        const origCreate = customBackend.createAnnotation.bind(customBackend);
        const origUpdate = customBackend.updateAnnotation.bind(customBackend);
        const origRestore = customBackend.restoreAnnotation.bind(customBackend);
        const origRelink = customBackend.relinkDocument.bind(customBackend);
        let releaseWrites!: () => void;
        let releaseRelink!: () => void;
        const writesGate = new Promise<void>((r) => {
          releaseWrites = r;
        });
        const relinkGate = new Promise<void>((r) => {
          releaseRelink = r;
        });
        let createCommitted!: () => void;
        let updateCommitted!: () => void;
        let restoreCommitted!: () => void;
        let relinkCommitted!: () => void;
        const waitAllWritesCommitted = Promise.all([
          new Promise<void>((r) => {
            createCommitted = r;
          }),
          new Promise<void>((r) => {
            updateCommitted = r;
          }),
          new Promise<void>((r) => {
            restoreCommitted = r;
          }),
        ]);
        const waitRelinkCommitted = new Promise<void>((r) => {
          relinkCommitted = r;
        });

        vi.spyOn(customBackend, 'createAnnotation').mockImplementationOnce(async (input) => {
          const res = await origCreate(input);
          createCommitted();
          await writesGate;
          return res;
        });
        vi.spyOn(customBackend, 'updateAnnotation').mockImplementationOnce(async (id, patch) => {
          const res = await origUpdate(id, patch);
          updateCommitted();
          await writesGate;
          return res;
        });
        vi.spyOn(customBackend, 'restoreAnnotation').mockImplementationOnce(async (id) => {
          const res = await origRestore(id);
          restoreCommitted();
          await writesGate;
          return res;
        });
        vi.spyOn(customBackend, 'relinkDocument').mockImplementationOnce(
          async (id, confirmInPlace) => {
            const res = await origRelink(id, confirmInPlace);
            relinkCommitted();
            await relinkGate;
            return res;
          },
        );

        let sawStaleLabelAfterHashChange = false;
        const unsubscribe = customStore.subscribe((next) => {
          const doc = next.documents.find((d) => d.id === docId);
          if (doc && doc.fileHash !== oldHash) {
            if (next.annotations.some((ann) => ann.locationLabel !== null)) {
              sawStaleLabelAfterHashChange = true;
            }
          }
        });

        customStore.getState().setSelection({
          documentId: docId,
          anchor: { format: 'txt', startByteOffset: 21, endByteOffset: 29, lineIndex: 2 },
          text: 'Line two',
          imagePng: null,
          locationLabel: 'Old chapter · Line 3',
          sourceFileHash: oldHash,
        });

        const createPromise = customStore.getState().createAnnotationFromSelection();
        const updatePromise = customStore
          .getState()
          .updateAnnotation(toUpdate.id, { note: 'same-turn note', color: null });
        const undoPromise = customStore.getState().undoRemoveAnnotation();
        await waitAllWritesCommitted;

        const relinkPromise = customStore.getState().relinkDocument(docId, false);
        await waitRelinkCommitted;

        // Deliver all three annotation write responses THEN relink in the same turn.
        releaseWrites();
        releaseRelink();
        const [created, , restored, relinked] = await Promise.all([
          createPromise,
          updatePromise,
          undoPromise,
          relinkPromise,
        ]);
        unsubscribe();

        expect(relinked?.contentChanged).toBe(true);
        expect(sawStaleLabelAfterHashChange).toBe(false);
        expect(created?.locationLabel).toBeNull();
        expect(restored?.locationLabel).toBeNull();

        const live = customStore.getState().annotations;
        expect(live).toHaveLength(3);
        expect(live.find((a) => a.id === toUpdate.id)?.note).toBe('same-turn note');
        for (const ann of live) {
          expect(ann.locationLabel).toBeNull();
        }

        const reopened = createStudySyncStore(customBackend);
        await reopened.getState().initialize();
        expect(reopened.getState().annotations).toHaveLength(3);
        expect(reopened.getState().annotations.find((a) => a.id === toUpdate.id)?.note).toBe(
          'same-turn note',
        );
        for (const ann of reopened.getState().annotations) {
          expect(ann.locationLabel).toBeNull();
        }
      }

      // 3) Same-turn same-hash relink (rename) preserves locationLabel in live state and reload.
      {
        const bytes = new TextEncoder().encode('Old chapter\nLine one\n');
        const customBackend = createMemoryBackend({
          library: {
            '/t/original.txt': bytes,
            '/t/renamed.txt': bytes,
          },
        });
        const customStore = createStudySyncStore(customBackend);
        await customStore.getState().initialize();
        await customStore.getState().openDocument();
        const docId = customStore.getState().activeDocumentId as string;
        const hash = customStore.getState().documents.find((d) => d.id === docId)!.fileHash;

        const origCreateExcerpt = customBackend.createExcerpt.bind(customBackend);
        const origRelink = customBackend.relinkDocument.bind(customBackend);
        let releaseExcerpt!: () => void;
        let releaseRelink!: () => void;
        let excerptCommitted!: () => void;
        let relinkCommitted!: () => void;
        const excerptGate = new Promise<void>((r) => {
          releaseExcerpt = r;
        });
        const relinkGate = new Promise<void>((r) => {
          releaseRelink = r;
        });
        const waitExcerptCommitted = new Promise<void>((r) => {
          excerptCommitted = r;
        });
        const waitRelinkCommitted = new Promise<void>((r) => {
          relinkCommitted = r;
        });

        vi.spyOn(customBackend, 'createExcerpt').mockImplementationOnce(async (input) => {
          const res = await origCreateExcerpt(input);
          excerptCommitted();
          await excerptGate;
          return res;
        });
        vi.spyOn(customBackend, 'relinkDocument').mockImplementationOnce(
          async (id, confirmInPlace) => {
            const res = await origRelink(id, confirmInPlace);
            relinkCommitted();
            await relinkGate;
            return res;
          },
        );

        customStore.getState().setSelection({
          documentId: docId,
          anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 11, lineIndex: 0 },
          text: 'Old chapter',
          imagePng: null,
          locationLabel: 'Old chapter · Line 1',
          sourceFileHash: hash,
        });

        const excerptPromise = customStore.getState().excerptSelection();
        await waitExcerptCommitted;
        const relinkPromise = customStore.getState().relinkDocument(docId, false);
        await waitRelinkCommitted;

        releaseExcerpt();
        releaseRelink();
        const [, relinked] = await Promise.all([excerptPromise, relinkPromise]);

        expect(relinked?.contentChanged).toBe(false);
        expect(customStore.getState().annotations[0]?.locationLabel).toBe('Old chapter · Line 1');

        const reopened = createStudySyncStore(customBackend);
        await reopened.getState().initialize();
        expect(reopened.getState().annotations[0]?.locationLabel).toBe('Old chapter · Line 1');
      }
    });

    it('preserves newer annotation edits when a relink locationLabel refresh delivers an older snapshot (#125)', async () => {
      // 1) Excerpt + same-turn relink -> refresh reads old snapshot (note: null) -> user saves
      // "Newest note" -> delayed refresh snapshot arrives -> live state and reload both keep
      // "Newest note" while locationLabel stays null.
      {
        const originalBytes = new TextEncoder().encode('Old chapter\nLine one\n');
        const revisedBytes = new TextEncoder().encode('Revised file.\n');
        const customBackend = createMemoryBackend({
          library: {
            '/t/original.txt': originalBytes,
            '/t/revised.txt': revisedBytes,
          },
        });
        const customStore = createStudySyncStore(customBackend);
        await customStore.getState().initialize();
        await customStore.getState().openDocument();
        const docId = customStore.getState().activeDocumentId as string;
        const oldHash = customStore.getState().documents.find((d) => d.id === docId)!.fileHash;

        const origCreateExcerpt = customBackend.createExcerpt.bind(customBackend);
        const origRelink = customBackend.relinkDocument.bind(customBackend);
        const origLoadGraph = customBackend.loadNotebookGraph.bind(customBackend);

        let releaseExcerpt!: () => void;
        let releaseRelink!: () => void;
        let releaseRefresh!: () => void;
        let excerptCommitted!: () => void;
        let relinkCommitted!: () => void;
        let refreshReadOldSnapshot!: () => void;

        const excerptGate = new Promise<void>((r) => {
          releaseExcerpt = r;
        });
        const relinkGate = new Promise<void>((r) => {
          releaseRelink = r;
        });
        const refreshGate = new Promise<void>((r) => {
          releaseRefresh = r;
        });
        const waitExcerptCommitted = new Promise<void>((r) => {
          excerptCommitted = r;
        });
        const waitRelinkCommitted = new Promise<void>((r) => {
          relinkCommitted = r;
        });
        const waitRefreshReadOldSnapshot = new Promise<void>((r) => {
          refreshReadOldSnapshot = r;
        });

        vi.spyOn(customBackend, 'createExcerpt').mockImplementationOnce(async (input) => {
          const result = await origCreateExcerpt(input);
          excerptCommitted();
          await excerptGate;
          return result;
        });
        vi.spyOn(customBackend, 'relinkDocument').mockImplementationOnce(
          async (id, confirmInPlace) => {
            const result = await origRelink(id, confirmInPlace);
            relinkCommitted();
            await relinkGate;
            return result;
          },
        );
        vi.spyOn(customBackend, 'loadNotebookGraph').mockImplementationOnce(async (notebookId) => {
          const snapshot = await origLoadGraph(notebookId);
          expect(snapshot.annotations[0]?.note).toBeNull();
          expect(snapshot.annotations[0]?.locationLabel).toBeNull();
          refreshReadOldSnapshot();
          await refreshGate;
          return snapshot;
        });

        customStore.getState().setSelection({
          documentId: docId,
          anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 11, lineIndex: 0 },
          text: 'Old chapter',
          imagePng: null,
          locationLabel: 'Old chapter · Line 1',
          sourceFileHash: oldHash,
        });

        const excerptPromise = customStore.getState().excerptSelection();
        await waitExcerptCommitted;
        const relinkPromise = customStore.getState().relinkDocument(docId, false);
        await waitRelinkCommitted;

        // Deliver excerpt then relink in the same turn so refresh starts after synchronous commit.
        releaseExcerpt();
        releaseRelink();
        await relinkPromise;
        await waitRefreshReadOldSnapshot;

        // While the refresh holds the older snapshot (note: null), save "Newest note".
        const annotationId = customStore.getState().annotations[0]!.id;
        expect(customStore.getState().annotations[0]?.locationLabel).toBeNull();
        await customStore
          .getState()
          .updateAnnotation(annotationId, { note: 'Newest note', color: null });
        expect(customStore.getState().annotations[0]?.note).toBe('Newest note');
        expect(customStore.getState().annotations[0]?.locationLabel).toBeNull();

        // Deliver the delayed refresh snapshot: must NOT roll back "Newest note".
        releaseRefresh();
        await excerptPromise;

        expect(customStore.getState().annotations).toHaveLength(1);
        expect(customStore.getState().annotations[0]?.note).toBe('Newest note');
        expect(customStore.getState().annotations[0]?.locationLabel).toBeNull();

        // Reloading from backend agrees.
        const reopened = createStudySyncStore(customBackend);
        await reopened.getState().initialize();
        expect(reopened.getState().annotations).toHaveLength(1);
        expect(reopened.getState().annotations[0]?.note).toBe('Newest note');
        expect(reopened.getState().annotations[0]?.locationLabel).toBeNull();
      }

      // 2) Same delayed refresh on createAnnotationFromSelection returns the merged record
      // with the newer note, and a deleted annotation is never resurrected by a late refresh.
      {
        const originalBytes = new TextEncoder().encode('Old chapter\nLine one\n');
        const revisedBytes = new TextEncoder().encode('Revised file.\n');
        const customBackend = createMemoryBackend({
          library: {
            '/t/original.txt': originalBytes,
            '/t/revised.txt': revisedBytes,
          },
        });
        const customStore = createStudySyncStore(customBackend);
        await customStore.getState().initialize();
        await customStore.getState().openDocument();
        const docId = customStore.getState().activeDocumentId as string;
        const oldHash = customStore.getState().documents.find((d) => d.id === docId)!.fileHash;

        const origCreate = customBackend.createAnnotation.bind(customBackend);
        const origRelink = customBackend.relinkDocument.bind(customBackend);
        const origLoadGraph = customBackend.loadNotebookGraph.bind(customBackend);

        let releaseCreate!: () => void;
        let releaseRelink!: () => void;
        let releaseRefresh!: () => void;
        let createCommitted!: () => void;
        let relinkCommitted!: () => void;
        let refreshReadOldSnapshot!: () => void;

        const createGate = new Promise<void>((r) => {
          releaseCreate = r;
        });
        const relinkGate = new Promise<void>((r) => {
          releaseRelink = r;
        });
        const refreshGate = new Promise<void>((r) => {
          releaseRefresh = r;
        });
        const waitCreateCommitted = new Promise<void>((r) => {
          createCommitted = r;
        });
        const waitRelinkCommitted = new Promise<void>((r) => {
          relinkCommitted = r;
        });
        const waitRefreshReadOldSnapshot = new Promise<void>((r) => {
          refreshReadOldSnapshot = r;
        });

        vi.spyOn(customBackend, 'createAnnotation').mockImplementationOnce(async (input) => {
          const result = await origCreate(input);
          createCommitted();
          await createGate;
          return result;
        });
        vi.spyOn(customBackend, 'relinkDocument').mockImplementationOnce(
          async (id, confirmInPlace) => {
            const result = await origRelink(id, confirmInPlace);
            relinkCommitted();
            await relinkGate;
            return result;
          },
        );
        vi.spyOn(customBackend, 'loadNotebookGraph').mockImplementationOnce(async (notebookId) => {
          const snapshot = await origLoadGraph(notebookId);
          refreshReadOldSnapshot();
          await refreshGate;
          return snapshot;
        });

        customStore.getState().setSelection({
          documentId: docId,
          anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 11, lineIndex: 0 },
          text: 'Old chapter',
          imagePng: null,
          locationLabel: 'Old chapter · Line 1',
          sourceFileHash: oldHash,
        });

        const createPromise = customStore.getState().createAnnotationFromSelection();
        await waitCreateCommitted;
        const relinkPromise = customStore.getState().relinkDocument(docId, false);
        await waitRelinkCommitted;

        releaseCreate();
        releaseRelink();
        await relinkPromise;
        await waitRefreshReadOldSnapshot;

        const annotationId = customStore.getState().annotations[0]!.id;
        await customStore
          .getState()
          .updateAnnotation(annotationId, { note: 'Newest note', color: null });

        releaseRefresh();
        const created = await createPromise;
        expect(created?.note).toBe('Newest note');
        expect(created?.locationLabel).toBeNull();
        expect(customStore.getState().annotations[0]?.note).toBe('Newest note');
        expect(customStore.getState().annotations[0]?.locationLabel).toBeNull();
      }
    });

    it('serializes per-annotation updateAnnotation patches across relinks, disjoint field edits, multi-save chains, and failures (#125)', async () => {
      // 1) Two saves edit different fields across a content-changing relink: pause note save,
      // relink, enqueue color save, release note save -> both note and color are preserved
      // while locationLabel stays null in live state, persisted backend, and reload.
      {
        const originalBytes = new TextEncoder().encode('Old chapter\nLine one\n');
        const revisedBytes = new TextEncoder().encode('Revised file.\n');
        const customBackend = createMemoryBackend({
          library: {
            '/t/original.txt': originalBytes,
            '/t/revised.txt': revisedBytes,
          },
        });
        const customStore = createStudySyncStore(customBackend);
        await customStore.getState().initialize();
        await customStore.getState().openDocument();
        const docId = customStore.getState().activeDocumentId as string;
        const notebookId = customStore.getState().notebook!.id;
        const oldHash = customStore.getState().documents.find((d) => d.id === docId)!.fileHash;

        customStore.getState().setSelection({
          documentId: docId,
          anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 11, lineIndex: 0 },
          text: 'Old chapter',
          imagePng: null,
          locationLabel: 'Old chapter · Line 1',
          sourceFileHash: oldHash,
        });
        const created = (await customStore.getState().createAnnotationFromSelection())!;

        const origUpdate = customBackend.updateAnnotation.bind(customBackend);
        const appliedOrder: string[] = [];
        let releaseNoteSave!: () => void;
        let noteSaveStarted!: () => void;
        const noteSaveGate = new Promise<void>((r) => {
          releaseNoteSave = r;
        });
        const waitNoteSaveStarted = new Promise<void>((r) => {
          noteSaveStarted = r;
        });

        vi.spyOn(customBackend, 'updateAnnotation')
          .mockImplementationOnce(async (id, patch) => {
            noteSaveStarted();
            await noteSaveGate;
            appliedOrder.push(`note:${patch.note ?? 'null'}`);
            return origUpdate(id, patch);
          })
          .mockImplementationOnce(async (id, patch) => {
            appliedOrder.push(`color:${patch.color ?? 'null'}`);
            return origUpdate(id, patch);
          });

        // Pause the note edit before it commits, then relink and enqueue a color edit.
        const noteSavePromise = customStore.getState().updateAnnotation(created.id, {
          note: 'Saved note',
          color: null,
        });
        await waitNoteSaveStarted;

        const relinked = await customStore.getState().relinkDocument(docId, false);
        expect(relinked?.contentChanged).toBe(true);

        const colorSavePromise = customStore.getState().updateAnnotation(created.id, {
          note: null,
          color: '#22c55e',
        });

        // Release the paused note save; the queued color save must run strictly after it.
        releaseNoteSave();
        await Promise.all([noteSavePromise, colorSavePromise]);

        expect(appliedOrder).toEqual(['note:Saved note', 'color:#22c55e']);
        expect(customStore.getState().annotations[0]?.note).toBe('Saved note');
        expect(customStore.getState().annotations[0]?.color).toBe('#22c55e');
        expect(customStore.getState().annotations[0]?.locationLabel).toBeNull();

        const persisted = (await customBackend.loadNotebookGraph(notebookId)).annotations[0];
        expect(persisted?.note).toBe('Saved note');
        expect(persisted?.color).toBe('#22c55e');
        expect(persisted?.locationLabel).toBeNull();

        const reopened = createStudySyncStore(customBackend);
        await reopened.getState().initialize();
        expect(reopened.getState().annotations[0]?.note).toBe('Saved note');
        expect(reopened.getState().annotations[0]?.color).toBe('#22c55e');
        expect(reopened.getState().annotations[0]?.locationLabel).toBeNull();
      }

      // 2) Three overlapping saves across a content-changing relink ("First note" -> "Second note"
      // -> "Third note"): all three execute in strict FIFO order with zero compensatory writes, so
      // live state, persisted record, and reloaded workspace all agree on "Third note" + null location.
      {
        const originalBytes = new TextEncoder().encode('Old chapter\nLine one\n');
        const revisedBytes = new TextEncoder().encode('Revised file.\n');
        const customBackend = createMemoryBackend({
          library: {
            '/t/original.txt': originalBytes,
            '/t/revised.txt': revisedBytes,
          },
        });
        const customStore = createStudySyncStore(customBackend);
        await customStore.getState().initialize();
        await customStore.getState().openDocument();
        const docId = customStore.getState().activeDocumentId as string;
        const notebookId = customStore.getState().notebook!.id;
        const oldHash = customStore.getState().documents.find((d) => d.id === docId)!.fileHash;

        customStore.getState().setSelection({
          documentId: docId,
          anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 11, lineIndex: 0 },
          text: 'Old chapter',
          imagePng: null,
          locationLabel: 'Old chapter · Line 1',
          sourceFileHash: oldHash,
        });
        const created = (await customStore.getState().createAnnotationFromSelection())!;

        const origUpdate = customBackend.updateAnnotation.bind(customBackend);
        const appliedNotes: (string | null)[] = [];
        let releaseFirst!: () => void;
        let firstStarted!: () => void;
        const firstGate = new Promise<void>((r) => {
          releaseFirst = r;
        });
        const waitFirstStarted = new Promise<void>((r) => {
          firstStarted = r;
        });

        const updateSpy = vi
          .spyOn(customBackend, 'updateAnnotation')
          .mockImplementation(async (id, patch) => {
            if (patch.note === 'First note') {
              firstStarted();
              await firstGate;
            }
            appliedNotes.push(patch.note);
            return origUpdate(id, patch);
          });

        const firstPromise = customStore
          .getState()
          .updateAnnotation(created.id, { note: 'First note', color: null });
        await waitFirstStarted;

        const relinked = await customStore.getState().relinkDocument(docId, false);
        expect(relinked?.contentChanged).toBe(true);

        const secondPromise = customStore
          .getState()
          .updateAnnotation(created.id, { note: 'Second note', color: null });
        const thirdPromise = customStore
          .getState()
          .updateAnnotation(created.id, { note: 'Third note', color: null });

        releaseFirst();
        await Promise.all([firstPromise, secondPromise, thirdPromise]);

        expect(updateSpy).toHaveBeenCalledTimes(3);
        expect(appliedNotes).toEqual(['First note', 'Second note', 'Third note']);
        expect(customStore.getState().annotations[0]?.note).toBe('Third note');
        expect(customStore.getState().annotations[0]?.locationLabel).toBeNull();

        const persisted = (await customBackend.loadNotebookGraph(notebookId)).annotations[0];
        expect(persisted?.note).toBe('Third note');
        expect(persisted?.locationLabel).toBeNull();

        const reopened = createStudySyncStore(customBackend);
        await reopened.getState().initialize();
        expect(reopened.getState().annotations[0]?.note).toBe('Third note');
        expect(reopened.getState().annotations[0]?.locationLabel).toBeNull();
      }

      // 3) Queue continues cleanly after a single save failure, and a failing later save does not
      // clobber the earlier succeeded save.
      {
        const originalBytes = new TextEncoder().encode('Old chapter\nLine one\n');
        const revisedBytes = new TextEncoder().encode('Revised file.\n');
        const customBackend = createMemoryBackend({
          library: {
            '/t/original.txt': originalBytes,
            '/t/revised.txt': revisedBytes,
          },
        });
        const customStore = createStudySyncStore(customBackend);
        await customStore.getState().initialize();
        await customStore.getState().openDocument();
        const docId = customStore.getState().activeDocumentId as string;
        const notebookId = customStore.getState().notebook!.id;
        const oldHash = customStore.getState().documents.find((d) => d.id === docId)!.fileHash;

        customStore.getState().setSelection({
          documentId: docId,
          anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 11, lineIndex: 0 },
          text: 'Old chapter',
          imagePng: null,
          locationLabel: 'Old chapter · Line 1',
          sourceFileHash: oldHash,
        });
        const created = (await customStore.getState().createAnnotationFromSelection())!;

        const origUpdate = customBackend.updateAnnotation.bind(customBackend);
        let releaseFirst!: () => void;
        let firstStarted!: () => void;
        const firstGate = new Promise<void>((r) => {
          releaseFirst = r;
        });
        const waitFirstStarted = new Promise<void>((r) => {
          firstStarted = r;
        });

        vi.spyOn(customBackend, 'updateAnnotation')
          .mockImplementationOnce(async (id, patch) => {
            firstStarted();
            await firstGate;
            return origUpdate(id, patch);
          })
          .mockRejectedValueOnce({ code: 'io', message: 'disk full' })
          .mockImplementationOnce(async (id, patch) => origUpdate(id, patch))
          .mockRejectedValueOnce({ code: 'io', message: 'disk full again' });

        const firstPromise = customStore
          .getState()
          .updateAnnotation(created.id, { note: 'Older note', color: null });
        await waitFirstStarted;

        await customStore.getState().relinkDocument(docId, false);

        const failedMiddlePromise = customStore
          .getState()
          .updateAnnotation(created.id, { note: 'Failed middle', color: null });
        const recoveredPromise = customStore
          .getState()
          .updateAnnotation(created.id, { note: 'Recovered note', color: null });
        const failedTailPromise = customStore
          .getState()
          .updateAnnotation(created.id, { note: 'Failed tail', color: null });

        releaseFirst();
        await Promise.all([firstPromise, failedMiddlePromise, recoveredPromise, failedTailPromise]);

        expect(customStore.getState().annotations[0]?.note).toBe('Recovered note');
        expect(customStore.getState().annotations[0]?.locationLabel).toBeNull();

        const persisted = (await customBackend.loadNotebookGraph(notebookId)).annotations[0];
        expect(persisted?.note).toBe('Recovered note');
        expect(persisted?.locationLabel).toBeNull();

        const reopened = createStudySyncStore(customBackend);
        await reopened.getState().initialize();
        expect(reopened.getState().annotations[0]?.note).toBe('Recovered note');
        expect(reopened.getState().annotations[0]?.locationLabel).toBeNull();
      }

      // 4) Delete waits for queued updates so undo restores every queued edit (note + color),
      // and a failed delete rolls back with the latest queued edits intact.
      {
        const originalBytes = new TextEncoder().encode('Old chapter\nLine one\n');
        const revisedBytes = new TextEncoder().encode('Revised file.\n');
        const customBackend = createMemoryBackend({
          library: {
            '/t/original.txt': originalBytes,
            '/t/revised.txt': revisedBytes,
          },
        });
        const customStore = createStudySyncStore(customBackend);
        await customStore.getState().initialize();
        await customStore.getState().openDocument();
        const docId = customStore.getState().activeDocumentId as string;
        const notebookId = customStore.getState().notebook!.id;
        const oldHash = customStore.getState().documents.find((d) => d.id === docId)!.fileHash;

        customStore.getState().setSelection({
          documentId: docId,
          anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 11, lineIndex: 0 },
          text: 'Old chapter',
          imagePng: null,
          locationLabel: 'Old chapter · Line 1',
          sourceFileHash: oldHash,
        });
        const created = (await customStore
          .getState()
          .createAnnotationFromSelection({ color: '#fde047' }))!;

        const origUpdate = customBackend.updateAnnotation.bind(customBackend);
        const origDelete = customBackend.deleteAnnotation.bind(customBackend);
        const callOrder: string[] = [];
        let releaseNoteResponse!: () => void;
        let noteCommitted!: () => void;
        const noteGate = new Promise<void>((r) => {
          releaseNoteResponse = r;
        });
        const waitNoteCommitted = new Promise<void>((r) => {
          noteCommitted = r;
        });

        vi.spyOn(customBackend, 'updateAnnotation')
          .mockImplementationOnce(async (id, patch) => {
            const result = await origUpdate(id, patch);
            callOrder.push('update:note');
            noteCommitted();
            await noteGate;
            return result;
          })
          .mockImplementationOnce(async (id, patch) => {
            callOrder.push('update:color');
            return origUpdate(id, patch);
          });
        vi.spyOn(customBackend, 'deleteAnnotation').mockImplementationOnce(async (id) => {
          callOrder.push('delete');
          return origDelete(id);
        });

        // 1) Start note edit and hold its response after backend commit.
        const notePromise = customStore.getState().updateAnnotation(created.id, {
          note: 'Saved note',
          color: null,
        });
        await waitNoteCommitted;

        // 2) Queue color edit and immediately delete while note response is still held.
        const colorPromise = customStore.getState().updateAnnotation(created.id, {
          note: null,
          color: '#22c55e',
        });
        const removePromise = customStore.getState().removeAnnotation(created.id);

        // 3) Release first response; color edit must commit before delete, then undo restores both.
        releaseNoteResponse();
        await Promise.all([notePromise, colorPromise, removePromise]);
        expect(customStore.getState().error).toBeNull();
        expect(callOrder).toEqual(['update:note', 'update:color', 'delete']);

        const restored = await customStore.getState().undoRemoveAnnotation();
        expect(restored?.note).toBe('Saved note');
        expect(restored?.color).toBe('#22c55e');
        expect(restored?.locationLabel).toBe('Old chapter · Line 1');
        expect(customStore.getState().annotations[0]?.note).toBe('Saved note');
        expect(customStore.getState().annotations[0]?.color).toBe('#22c55e');

        const persisted = (await customBackend.loadNotebookGraph(notebookId)).annotations[0];
        expect(persisted?.note).toBe('Saved note');
        expect(persisted?.color).toBe('#22c55e');

        const reopened = createStudySyncStore(customBackend);
        await reopened.getState().initialize();
        expect(reopened.getState().annotations[0]?.note).toBe('Saved note');
        expect(reopened.getState().annotations[0]?.color).toBe('#22c55e');

        // 4b) Queued edits -> delete -> immediate undo (before queued saves finish) ->
        // queued saves finish -> delete fails and rolls back: live UI and reloaded workspace
        // must both keep the updated note, color, and cleared locationLabel.
        let releaseSecondNote!: () => void;
        let secondNoteCommitted!: () => void;
        const secondNoteGate = new Promise<void>((r) => {
          releaseSecondNote = r;
        });
        const waitSecondNoteCommitted = new Promise<void>((r) => {
          secondNoteCommitted = r;
        });

        vi.spyOn(customBackend, 'updateAnnotation')
          .mockImplementationOnce(async (id, patch) => {
            const result = await origUpdate(id, patch);
            secondNoteCommitted();
            await secondNoteGate;
            return result;
          })
          .mockImplementationOnce(async (id, patch) => origUpdate(id, patch));
        vi.spyOn(customBackend, 'deleteAnnotation').mockRejectedValueOnce({
          code: 'io',
          message: 'delete failed',
        });

        const secondNotePromise = customStore.getState().updateAnnotation(created.id, {
          note: 'After undo note',
          color: null,
        });
        await waitSecondNoteCommitted;

        await customStore.getState().relinkDocument(docId, false);
        const secondColorPromise = customStore.getState().updateAnnotation(created.id, {
          note: null,
          color: '#3b82f6',
        });
        const failedDeletePromise = customStore.getState().removeAnnotation(created.id);
        // Trigger immediate Undo while queued saves and delete are still pending, consuming
        // `deletedAnnotationHistory` before the queued edits finish.
        const immediateUndoPromise = customStore.getState().undoRemoveAnnotation();

        releaseSecondNote();
        await Promise.all([
          secondNotePromise,
          secondColorPromise,
          failedDeletePromise,
          immediateUndoPromise,
        ]);

        expect(customStore.getState().annotations).toHaveLength(1);
        expect(customStore.getState().annotations[0]?.note).toBe('After undo note');
        expect(customStore.getState().annotations[0]?.color).toBe('#3b82f6');
        expect(customStore.getState().annotations[0]?.locationLabel).toBeNull();

        const reopenedAfterFailedDelete = createStudySyncStore(customBackend);
        await reopenedAfterFailedDelete.getState().initialize();
        expect(reopenedAfterFailedDelete.getState().annotations).toHaveLength(1);
        expect(reopenedAfterFailedDelete.getState().annotations[0]?.note).toBe('After undo note');
        expect(reopenedAfterFailedDelete.getState().annotations[0]?.color).toBe('#3b82f6');
        expect(reopenedAfterFailedDelete.getState().annotations[0]?.locationLabel).toBeNull();
      }
    });

    it('keeps a document hidden when an older dropFiles response resolves after hideRecentDocument', async () => {
      const bytes = new TextEncoder().encode('drop-hide race');
      const file = new File([bytes], 'drop-race.txt', { type: 'text/plain' });
      await state().dropFiles([file]);
      const docId = state().activeDocumentId as string;
      state().closeDocument(docId);

      const originalDrop = backend.dropFiles.bind(backend);
      let releaseDrop!: () => void;
      const dropGate = new Promise<void>((resolve) => {
        releaseDrop = resolve;
      });
      let dropCommitted = false;
      const dropSpy = vi.spyOn(backend, 'dropFiles').mockImplementationOnce(async (files) => {
        const result = await originalDrop(files);
        dropCommitted = true;
        await dropGate;
        return result;
      });

      const dropPromise = state().dropFiles([file]);
      await vi.waitFor(() => expect(dropCommitted).toBe(true));

      await state().hideRecentDocument(docId);
      expect(selectRecentDocuments(state().documents).map((doc) => doc.id)).not.toContain(docId);

      releaseDrop();
      await dropPromise;

      expect(selectRecentDocuments(state().documents).map((doc) => doc.id)).not.toContain(docId);
      const stored = state().documents.find((doc) => doc.id === docId)!;
      expect(stored.hiddenFromRecentAt).toBeTruthy();
      dropSpy.mockRestore();
    });

    it('guards Recent reconciliation reads against newer mutations and converges after delayed cancelled relinks', async () => {
      const firstId = await openDocument();
      state().closeDocument(firstId);

      // 1. Overlapped hide finishes before delayed cancelled relink -> cancelled relink converges to DB.
      const origHide = backend.hideDocumentFromRecent.bind(backend);
      let releaseHide!: () => void;
      const hideGate = new Promise<void>((resolve) => {
        releaseHide = resolve;
      });
      const hideSpy = vi
        .spyOn(backend, 'hideDocumentFromRecent')
        .mockImplementationOnce(async (id) => {
          const updated = await origHide(id);
          await hideGate;
          return updated;
        });

      let resolveRelink!: (value: null) => void;
      const relinkSpy = vi.spyOn(backend, 'relinkDocument').mockImplementationOnce(
        () =>
          new Promise<null>((resolve) => {
            resolveRelink = resolve;
          }),
      );

      const hidePromise = state().hideRecentDocument(firstId);
      await vi.waitFor(() => expect(hideSpy).toHaveBeenCalledWith(firstId));

      const cancelledRelink = state().relinkDocument(firstId);
      await vi.waitFor(() => expect(relinkSpy).toHaveBeenCalledWith(firstId, false));

      releaseHide();
      await hidePromise;
      // Still hidden = false in store because cancelled relink has not finished yet.
      expect(selectRecentDocuments(state().documents).map((doc) => doc.id)).toContain(firstId);

      // Cancelling relink drains active Recent ops and triggers authoritative DB convergence.
      resolveRelink(null);
      await cancelledRelink;
      expect(selectRecentDocuments(state().documents).map((doc) => doc.id)).not.toContain(firstId);
      hideSpy.mockRestore();
      relinkSpy.mockRestore();

      // 2. A stale reconcile listDocuments read returning after a newer hide cannot restore visibility.
      const secondId = await openDocument();
      state().closeDocument(secondId);

      const origTouch = backend.touchDocumentOpened.bind(backend);
      let releaseTouch!: () => void;
      const touchGate = new Promise<void>((resolve) => {
        releaseTouch = resolve;
      });
      const touchSpy = vi
        .spyOn(backend, 'touchDocumentOpened')
        .mockImplementationOnce(async (id) => {
          const updated = await origTouch(id);
          await touchGate;
          return updated;
        });
      const relinkOverlapSpy = vi.spyOn(backend, 'relinkDocument').mockResolvedValueOnce(null);

      const reopenPromise = state().reopenRecentDocument(secondId);
      await vi.waitFor(() => expect(touchSpy).toHaveBeenCalledWith(secondId));
      await state().relinkDocument(secondId);

      // Delay the first reconcile read with the pre-hide unhidden snapshot.
      const staleSnapshot = (await backend.listDocuments()).map((doc) => ({ ...doc }));
      let resolveStaleRead!: (docs: StudyDocument[]) => void;
      const realListDocuments = backend.listDocuments.bind(backend);
      const listSpy = vi.spyOn(backend, 'listDocuments').mockImplementationOnce(
        () =>
          new Promise<StudyDocument[]>((resolve) => {
            resolveStaleRead = resolve;
          }),
      );

      releaseTouch();
      await vi.waitFor(() => expect(listSpy).toHaveBeenCalledTimes(1));

      // While the first reconcile listDocuments is in flight, hide the document cleanly.
      const hideAfterPromise = state().hideRecentDocument(secondId);
      await hideAfterPromise;
      expect(selectRecentDocuments(state().documents).map((doc) => doc.id)).not.toContain(secondId);

      // Now the stale unhidden read returns late -> must not overwrite the newer hidden state.
      resolveStaleRead(staleSnapshot);
      await reopenPromise;
      state().closeDocument(secondId);

      expect(selectRecentDocuments(state().documents).map((doc) => doc.id)).not.toContain(secondId);
      expect(
        (await realListDocuments()).find((doc) => doc.id === secondId)?.hiddenFromRecentAt,
      ).toBeTruthy();

      touchSpy.mockRestore();
      relinkOverlapSpy.mockRestore();
      listSpy.mockRestore();

      // 3. A stale post-unlock reconcile read returning after a newer reopen cannot re-hide the book.
      const thirdId = await openDocument();
      state().closeDocument(thirdId);

      const origTouch3 = backend.touchDocumentOpened.bind(backend);
      let touch3Committed = false;
      const touchSpy3 = vi
        .spyOn(backend, 'touchDocumentOpened')
        .mockImplementationOnce(async (id) => {
          const updated = await origTouch3(id);
          touch3Committed = true;
          return updated;
        });
      const origVerify3 = backend.verifyDocumentSource.bind(backend);
      let releaseVerify3!: () => void;
      const verifyGate3 = new Promise<void>((resolve) => {
        releaseVerify3 = resolve;
      });
      const verifySpy3 = vi
        .spyOn(backend, 'verifyDocumentSource')
        .mockImplementationOnce(async (id) => {
          await verifyGate3;
          return origVerify3(id);
        });

      const pendingReopen3 = state().reopenRecentDocument(thirdId);
      await vi.waitFor(() => expect(touch3Committed).toBe(true));
      await state().hideRecentDocument(thirdId);

      const releaseLock3 = state().lockDocument(thirdId);
      releaseVerify3();
      await pendingReopen3;

      const staleHiddenSnapshot = (await backend.listDocuments()).map((doc) => ({ ...doc }));
      let resolvePostUnlockRead!: (docs: StudyDocument[]) => void;
      const postUnlockListSpy = vi.spyOn(backend, 'listDocuments').mockImplementationOnce(
        () =>
          new Promise<StudyDocument[]>((resolve) => {
            resolvePostUnlockRead = resolve;
          }),
      );

      releaseLock3();
      await vi.waitFor(() => expect(postUnlockListSpy).toHaveBeenCalledTimes(1));

      // A newer reopen completes before the post-unlock reconcile read returns.
      await state().reopenRecentDocument(thirdId);
      expect(selectRecentDocuments(state().documents).map((doc) => doc.id)).toContain(thirdId);

      resolvePostUnlockRead(staleHiddenSnapshot);
      await Promise.resolve();
      await Promise.resolve();

      expect(selectRecentDocuments(state().documents).map((doc) => doc.id)).toContain(thirdId);
      expect(
        (await realListDocuments()).find((doc) => doc.id === thirdId)?.hiddenFromRecentAt,
      ).toBeNull();

      touchSpy3.mockRestore();
      verifySpy3.mockRestore();
      postUnlockListSpy.mockRestore();
    });

    it('restores open tabs, active document, and reading preferences on restart while ignoring unknown document ids', async () => {
      const firstId = await openDocument();
      const secondId = await openDocument();
      state().activateDocument(firstId);
      await state().updateReadingPreferences({
        theme: 'dark',
        fontSize: 130,
      });

      // Inject an unknown document id into the saved session to verify defensive filtering on restart.
      await backend.saveWorkspaceSession({
        openDocumentIds: [firstId, 'deleted-doc-id', secondId],
        activeDocumentId: firstId,
        immersive: false,
      });

      const restarted = createStudySyncStore(backend);
      await restarted.getState().initialize();

      expect(restarted.getState().openDocumentIds).toEqual([firstId, secondId]);
      expect(restarted.getState().activeDocumentId).toBe(firstId);
      expect(restarted.getState().readingPreferences).toMatchObject({
        theme: 'dark',
        fontSize: 130,
      });
    });

    it('persists immersive reading with the session and restores it on restart', async () => {
      const firstId = await openDocument();
      expect(state().immersive).toBe(false);
      state().setImmersive(true);
      await vi.waitFor(async () =>
        expect((await backend.getWorkspaceSession()).immersive).toBe(true),
      );

      const restarted = createStudySyncStore(backend);
      await restarted.getState().initialize();
      expect(restarted.getState().immersive).toBe(true);
      expect(restarted.getState().openDocumentIds).toEqual([firstId]);

      restarted.getState().setImmersive(false);
      await vi.waitFor(async () =>
        expect((await backend.getWorkspaceSession()).immersive).toBe(false),
      );
    });

    describe('focus mode with "Focus mode uses full screen"', () => {
      /** A window whose full screen the test controls, as the reader or the OS would. */
      const withWindow = async () => {
        const appWindow: { fullscreen: boolean; notify: (fullscreen: boolean) => void } = {
          fullscreen: false,
          notify: () => undefined,
        };
        const windowed = createMemoryBackend();
        windowed.isFullscreen = async () => appWindow.fullscreen;
        const setFullscreen = vi.fn(async (fullscreen: boolean) => {
          if (fullscreen === appWindow.fullscreen) return;
          appWindow.fullscreen = fullscreen;
          appWindow.notify(fullscreen);
        });
        windowed.setFullscreen = setFullscreen;
        windowed.onFullscreenChange = (listener) => {
          appWindow.notify = listener;
          return () => undefined;
        };
        const windowStore = createStudySyncStore(windowed);
        await windowStore.getState().initialize();
        return { appWindow, setFullscreen, get: () => windowStore.getState() };
      };

      it('stays out of full screen while the preference is off', async () => {
        const { setFullscreen, get } = await withWindow();
        get().setImmersive(true);
        get().setImmersive(false);
        expect(setFullscreen).not.toHaveBeenCalled();
      });

      it('enters full screen with focus mode and leaves it with focus mode', async () => {
        const { appWindow, get } = await withWindow();
        await get().updateReadingPreferences({ focusModeFullScreen: true });
        get().setImmersive(true);
        await vi.waitFor(() => expect(get().fullscreen).toBe(true));
        expect(get().fullscreenFromFocusMode).toBe(true);

        get().setImmersive(false);
        await vi.waitFor(() => expect(get().fullscreen).toBe(false));
        expect(appWindow.fullscreen).toBe(false);
        expect(get().fullscreenFromFocusMode).toBe(false);
      });

      it('leaves full screen the reader chose alone', async () => {
        const { appWindow, setFullscreen, get } = await withWindow();
        await get().updateReadingPreferences({ focusModeFullScreen: true });
        await get().setFullscreen(true);
        setFullscreen.mockClear();

        get().setImmersive(true);
        get().setImmersive(false);
        expect(setFullscreen).not.toHaveBeenCalled();
        expect(appWindow.fullscreen).toBe(true);
      });

      it('hands full screen back once the reader leaves it some other way', async () => {
        const { appWindow, setFullscreen, get } = await withWindow();
        await get().updateReadingPreferences({ focusModeFullScreen: true });
        get().setImmersive(true);
        await vi.waitFor(() => expect(get().fullscreen).toBe(true));

        // The window's own button, or View ▸ Exit Full Screen; then back in by hand.
        await get().setFullscreen(false);
        expect(get().fullscreenFromFocusMode).toBe(false);
        await get().setFullscreen(true);
        setFullscreen.mockClear();

        get().setImmersive(false);
        expect(setFullscreen).not.toHaveBeenCalled();
        expect(appWindow.fullscreen).toBe(true);
      });

      it('does not strand the window in full screen when focus mode ends first', async () => {
        const { appWindow, setFullscreen, get } = await withWindow();
        // The window takes a moment to go full screen: until the test lets it.
        let finishEntering = () => undefined as void;
        const entered = new Promise<void>((settle) => {
          finishEntering = settle;
        });
        setFullscreen.mockImplementationOnce(async (fullscreen: boolean) => {
          await entered;
          appWindow.fullscreen = fullscreen;
          appWindow.notify(fullscreen);
        });
        await get().updateReadingPreferences({ focusModeFullScreen: true });
        get().setImmersive(true);
        // After the request to enter is sent, before it has settled.
        await vi.waitFor(() => expect(setFullscreen).toHaveBeenCalledTimes(1));
        get().setImmersive(false);
        finishEntering();
        // Enter, the exit that found nothing to leave yet, then the exit once it had.
        await vi.waitFor(() => expect(setFullscreen).toHaveBeenCalledTimes(3));
        expect(setFullscreen.mock.calls.map(([fullscreen]) => fullscreen)).toEqual([
          true,
          false,
          false,
        ]);
        await vi.waitFor(() => expect(appWindow.fullscreen).toBe(false));
        await vi.waitFor(() => expect(get().fullscreen).toBe(false));
      });

      it('does not ask for full screen when focus mode ends before the window answers', async () => {
        const { setFullscreen, get } = await withWindow();
        await get().updateReadingPreferences({ focusModeFullScreen: true });
        get().setImmersive(true);
        get().setImmersive(false);
        await new Promise((settle) => setTimeout(settle, 10));
        expect(setFullscreen).not.toHaveBeenCalled();
        expect(get().fullscreenFromFocusMode).toBe(false);
      });

      it('keeps ownership through a stale "not full screen" report during the animation', async () => {
        const { appWindow, setFullscreen, get } = await withWindow();
        // The first resize of the enter animation reports `false` before the window is full screen.
        setFullscreen.mockImplementationOnce(async (fullscreen: boolean) => {
          appWindow.notify(false);
          appWindow.fullscreen = fullscreen;
        });
        await get().updateReadingPreferences({ focusModeFullScreen: true });
        get().setImmersive(true);
        await vi.waitFor(() => expect(get().fullscreen).toBe(true));
        expect(get().fullscreenFromFocusMode).toBe(true);

        get().setImmersive(false);
        await vi.waitFor(() => expect(appWindow.fullscreen).toBe(false));
        await vi.waitFor(() => expect(get().fullscreen).toBe(false));
      });

      it('leaves a window that started full screen to the reader', async () => {
        const appWindow = { fullscreen: true };
        const windowed = createMemoryBackend();
        windowed.isFullscreen = async () => appWindow.fullscreen;
        const setFullscreen = vi.fn(async (fullscreen: boolean) => {
          appWindow.fullscreen = fullscreen;
        });
        windowed.setFullscreen = setFullscreen;
        windowed.onFullscreenChange = () => () => undefined;
        const windowStore = createStudySyncStore(windowed);
        await windowStore.getState().initialize();
        const get = () => windowStore.getState();
        expect(get().fullscreen).toBe(true);

        await get().updateReadingPreferences({ focusModeFullScreen: true });
        get().setImmersive(true);
        get().setImmersive(false);
        await new Promise((settle) => setTimeout(settle, 10));
        expect(setFullscreen).not.toHaveBeenCalled();
        expect(appWindow.fullscreen).toBe(true);
      });

      it('finds a full screen the store has not heard about yet before claiming it', async () => {
        const { appWindow, setFullscreen, get } = await withWindow();
        // Full screen with no resize report reaching the store.
        appWindow.fullscreen = true;
        await get().updateReadingPreferences({ focusModeFullScreen: true });
        get().setImmersive(true);
        await vi.waitFor(() => expect(get().fullscreen).toBe(true));
        expect(get().fullscreenFromFocusMode).toBe(false);
        get().setImmersive(false);
        expect(setFullscreen).not.toHaveBeenCalled();
        expect(appWindow.fullscreen).toBe(true);
      });

      it('leaves focus mode without an error when the window will not leave full screen', async () => {
        const { setFullscreen, get } = await withWindow();
        await get().updateReadingPreferences({ focusModeFullScreen: true });
        get().setImmersive(true);
        await vi.waitFor(() => expect(get().fullscreenFromFocusMode).toBe(true));
        setFullscreen.mockRejectedValueOnce(new Error('denied'));
        get().setImmersive(false);
        await vi.waitFor(() => expect(setFullscreen).toHaveBeenCalledTimes(2));
        await new Promise((settle) => setTimeout(settle, 0));
        expect(get().immersive).toBe(false);
        expect(get().error).toBeNull();
      });

      it('stays in focus mode, without an error, when full screen is refused', async () => {
        const { setFullscreen, get } = await withWindow();
        setFullscreen.mockRejectedValueOnce(new Error('denied'));
        await get().updateReadingPreferences({ focusModeFullScreen: true });
        get().setImmersive(true);
        await vi.waitFor(() => expect(get().fullscreenFromFocusMode).toBe(false));
        expect(get().immersive).toBe(true);
        expect(get().error).toBeNull();
      });
    });

    it('detects missing, moved, and changed sources across PDF, EPUB, and TXT, and relinks while preserving notes', async () => {
      let pdfBytes = new TextEncoder().encode('pdf-v1');
      let epubBytes = new TextEncoder().encode('epub-v1');
      let txtBytes: Uint8Array | null = new TextEncoder().encode('txt-v1');

      const mutableBackend = createMemoryBackend({
        library: {
          '/lib/paper.pdf': async () => pdfBytes,
          '/lib/book.epub': async () => epubBytes,
          '/lib/notes.txt': async () => {
            if (!txtBytes) throw new Error('missing file');
            return txtBytes;
          },
          '/lib/notes-moved.txt': new TextEncoder().encode('txt-v1'),
        },
      });
      const recoveryStore = createStudySyncStore(mutableBackend);
      await recoveryStore.getState().initialize();

      // Open PDF, EPUB, and TXT.
      await recoveryStore.getState().openDocument();
      const pdfId = recoveryStore.getState().activeDocumentId as string;
      await recoveryStore.getState().openDocument();
      const epubId = recoveryStore.getState().activeDocumentId as string;
      await recoveryStore.getState().openDocument();
      const txtId = recoveryStore.getState().activeDocumentId as string;

      // Create an annotation on the TXT document and record a reading cursor on PDF.
      recoveryStore.getState().setSelection({
        documentId: txtId,
        anchor: txtAnchor,
        text: 'txt-v1',
        imagePng: null,
      });
      await recoveryStore.getState().createAnnotationFromSelection({ note: 'important txt note' });
      recoveryStore.getState().reportCursor(pdfId, pdfAnchor as ReaderSelection['anchor']);

      // 1. Delete `/lib/notes.txt` -> verify reports `missing`, relink to `/lib/notes-moved.txt` (identical hash).
      txtBytes = null;
      const missingStatus = await recoveryStore.getState().verifyDocumentSource(txtId);
      expect(missingStatus?.state).toBe('missing');
      expect(recoveryStore.getState().documentSourceStatuses[txtId]?.state).toBe('missing');
      // Annotations remain preserved even while source is missing.
      expect(selectDocumentAnnotations(recoveryStore.getState().annotations, txtId)).toHaveLength(
        1,
      );

      const movedRelink = await recoveryStore.getState().relinkDocument(txtId, false);
      expect(movedRelink?.contentChanged).toBe(false);
      expect(movedRelink?.document.title).toBe('notes-moved');
      expect(recoveryStore.getState().documentSourceStatuses[txtId]?.state).toBe('ok');
      expect(recoveryStore.getState().relinkedNonceByDocumentId[txtId]).toBe(1);

      // 2. Modify PDF and EPUB in place -> verify reports `changed`, confirm in-place relink clears stale cursor.
      pdfBytes = new TextEncoder().encode('pdf-v2-revised');
      epubBytes = new TextEncoder().encode('epub-v2-revised');

      const pdfStatus = await recoveryStore.getState().verifyDocumentSource(pdfId);
      const epubStatus = await recoveryStore.getState().verifyDocumentSource(epubId);
      expect(pdfStatus?.state).toBe('changed');
      expect(epubStatus?.state).toBe('changed');

      const pdfRelinked = await recoveryStore.getState().relinkDocument(pdfId, true);
      expect(pdfRelinked?.contentChanged).toBe(true);
      expect(pdfRelinked?.document.lastCursorAnchor).toBeNull();
      expect(recoveryStore.getState().documentSourceStatuses[pdfId]?.state).toBe('ok');

      const epubRelinked = await recoveryStore.getState().relinkDocument(epubId, true);
      expect(epubRelinked?.contentChanged).toBe(true);
      expect(recoveryStore.getState().documentSourceStatuses[epubId]?.state).toBe('ok');
    });
  });
});

describe('nextNodePosition', () => {
  const node = (id: string, parentNodeId: string | null, posX = 0, posY = 0) => ({
    id,
    notebookId: 'n',
    cardId: 'c',
    parentNodeId,
    posX,
    posY,
    isCollapsed: false,
    style: null,
  });

  const rectsOverlap = (
    a: { x: number; y: number; width: number; height: number },
    b: { x: number; y: number; width: number; height: number },
  ) => a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;

  it('places ten consecutive roots without any overlapping rectangles (#128)', () => {
    const nodes: ReturnType<typeof node>[] = [];
    for (let i = 0; i < 10; i += 1) {
      const pos = nextNodePosition(nodes, null);
      nodes.push(node(`r${i}`, null, pos.x, pos.y));
    }

    for (let i = 0; i < nodes.length; i += 1) {
      for (let j = i + 1; j < nodes.length; j += 1) {
        const a = nodes[i]!;
        const b = nodes[j]!;
        expect(
          rectsOverlap(
            { x: a.posX, y: a.posY, ...DEFAULT_CARD_SIZE },
            { x: b.posX, y: b.posY, ...DEFAULT_CARD_SIZE },
          ),
        ).toBe(false);
      }
    }
    // Wraps to a second column once the first column reaches the height cap.
    expect(new Set(nodes.map((n) => n.posX)).size).toBeGreaterThanOrEqual(2);
  });

  it('respects mixed measured card heights and wraps cleanly into columns (#128)', () => {
    const measuredHeights = [52, 240, 120, 190, 60, 260, 88, 150, 72, 130];
    const nodes: ReturnType<typeof node>[] = [];
    const nodeSizes: Record<string, { width: number; height: number }> = {};

    for (let i = 0; i < measuredHeights.length; i += 1) {
      const pos = nextNodePosition(nodes, null, { nodeSizes });
      const id = `mixed-${i}`;
      nodes.push(node(id, null, pos.x, pos.y));
      nodeSizes[id] = { width: 240, height: measuredHeights[i]! };
    }

    for (let i = 0; i < nodes.length; i += 1) {
      for (let j = i + 1; j < nodes.length; j += 1) {
        const a = nodes[i]!;
        const b = nodes[j]!;
        const sizeA = nodeSizes[a.id]!;
        const sizeB = nodeSizes[b.id]!;
        expect(
          rectsOverlap(
            { x: a.posX, y: a.posY, width: sizeA.width, height: sizeA.height },
            { x: b.posX, y: b.posY, width: sizeB.width, height: sizeB.height },
          ),
        ).toBe(false);
      }
    }
    // Second card clears the first card's actual measured height + gap.
    expect(nodes[1]!.posY).toBe(nodes[0]!.posY + measuredHeights[0]! + ROOT_CARD_GAP);
    // Third card clears the tall 240px second card without overlapping it.
    expect(nodes[2]!.posY).toBe(nodes[1]!.posY + measuredHeights[1]! + ROOT_CARD_GAP);
    expect(nodes[2]!.posY + DEFAULT_CARD_SIZE.height).toBeLessThanOrEqual(ROOT_COLUMN_MAX_BOTTOM);
  });

  it('never lands on a surviving card after deleting one, and leaves existing positions untouched (#116, #128)', () => {
    const first = nextNodePosition([], null);
    const n1 = node('a', null, first.x, first.y);
    const second = nextNodePosition([n1], null);
    const n2 = node('b', null, second.x, second.y);
    const third = nextNodePosition([n1, n2], null);
    const n3 = node('c', null, third.x, third.y);

    // Delete middle card `n2`; next root fits cleanly without touching `n1` or `n3`.
    const replacement = nextNodePosition([n1, n3], null);
    const candidate = { x: replacement.x, y: replacement.y, ...DEFAULT_CARD_SIZE };
    expect(rectsOverlap(candidate, { x: n1.posX, y: n1.posY, ...DEFAULT_CARD_SIZE })).toBe(false);
    expect(rectsOverlap(candidate, { x: n3.posX, y: n3.posY, ...DEFAULT_CARD_SIZE })).toBe(false);

    // Even if `n1` grew tall enough to encroach on the vacated slot, placement skips past `n3`.
    const tallPlacement = nextNodePosition([n1, n3], null, {
      nodeSizes: { a: { width: 240, height: 220 }, c: { width: 240, height: 100 } },
    });
    const tallCandidate = { x: tallPlacement.x, y: tallPlacement.y, ...DEFAULT_CARD_SIZE };
    expect(rectsOverlap(tallCandidate, { x: n1.posX, y: n1.posY, width: 240, height: 220 })).toBe(
      false,
    );
    expect(rectsOverlap(tallCandidate, { x: n3.posX, y: n3.posY, width: 240, height: 100 })).toBe(
      false,
    );
  });

  it('avoids existing child subtrees when placing new root cards (#128)', () => {
    const root = node('r', null, 40, 40);
    const child = node('c', 'r', 360, 40);
    // Fill column 0 so root placement moves to column 1 (x = 300), which horizontally overlaps child (x = 360).
    const filler1 = node('f1', null, 40, 172);
    const filler2 = node('f2', null, 40, 304);
    const filler3 = node('f3', null, 40, 436);
    const placed = nextNodePosition([root, child, filler1, filler2, filler3], null);
    expect(
      rectsOverlap(
        { x: placed.x, y: placed.y, ...DEFAULT_CARD_SIZE },
        { x: child.posX, y: child.posY, ...DEFAULT_CARD_SIZE },
      ),
    ).toBe(false);
  });

  it('places children to the right of the parent, below their siblings', () => {
    const parent = node('p', null, 100, 100);
    const first = nextNodePosition([parent], 'p');
    const second = nextNodePosition([parent, node('c', 'p')], 'p');
    expect(first.x).toBeGreaterThan(100);
    expect(first.y).toBe(100);
    expect(second.x).toBe(first.x);
    expect(second.y).toBeGreaterThan(first.y);
  });

  it('checks full card dimensions and gap for children against offset roots and tall siblings (#186)', () => {
    // Repro: parent at (40, 40) and offset root at (360, 10), 30 px above the child slot (360, 40).
    const parent = node('p', null, 40, 40);
    const offsetRoot = node('offset', null, 360, 10);
    const childPos = nextNodePosition([parent, offsetRoot], 'p');
    expect(childPos.x).toBe(360);
    expect(
      rectsOverlap(
        { x: childPos.x, y: childPos.y, ...DEFAULT_CARD_SIZE },
        { x: offsetRoot.posX, y: offsetRoot.posY, ...DEFAULT_CARD_SIZE },
      ),
    ).toBe(false);
    expect(childPos.y).toBeGreaterThanOrEqual(
      offsetRoot.posY + DEFAULT_CARD_SIZE.height + ROOT_CARD_GAP,
    );

    // Tall sibling (measured 240 px high) at (360, 40): next sibling clears its full height + gap.
    const tallSibling = node('tall', 'p', 360, 40);
    const nextChildPos = nextNodePosition([parent, tallSibling], 'p', {
      nodeSizes: { tall: { width: 240, height: 240 } },
    });
    expect(nextChildPos.x).toBe(360);
    expect(
      rectsOverlap(
        { x: nextChildPos.x, y: nextChildPos.y, ...DEFAULT_CARD_SIZE },
        { x: tallSibling.posX, y: tallSibling.posY, width: 240, height: 240 },
      ),
    ).toBe(false);
    expect(nextChildPos.y).toBeGreaterThanOrEqual(tallSibling.posY + 240 + ROOT_CARD_GAP);
  });

  it('treats an unknown parent as no parent', () => {
    expect(nextNodePosition([], 'missing')).toEqual(nextNodePosition([], null));
  });
});

describe('PDF layouts', () => {
  const twoPage: PdfLayout = {
    displayMode: 'two-page',
    zoomMode: 'custom',
    scale: 1.5,
    rotation: 270,
    coverPageAlone: true,
  };

  const setup = async () => {
    const backend = createMemoryBackend({
      library: Object.fromEntries(
        ['first.pdf', 'second.pdf', 'notes.txt'].map((name) => [
          `/test/${name}`,
          new TextEncoder().encode(`content:${name}`),
        ]),
      ),
    });
    const store = createStudySyncStore(backend);
    await store.getState().initialize();
    const open = async () => {
      await store.getState().openDocument();
      return store.getState().activeDocumentId as string;
    };
    return { backend, store, open };
  };

  it('loads, saves, and restores a PDF layout across a restart', async () => {
    const { backend, store, open } = await setup();
    const pdfId = await open();
    await store.getState().loadPdfLayout(pdfId);
    expect(store.getState().pdfLayouts[pdfId]).toEqual(DEFAULT_PDF_LAYOUT);

    await store.getState().savePdfLayout(pdfId, twoPage);
    expect(store.getState().pdfLayouts[pdfId]).toEqual(twoPage);
    await expect(backend.getPdfLayout(pdfId)).resolves.toEqual(twoPage);

    const restarted = createStudySyncStore(backend);
    await restarted.getState().initialize();
    expect(restarted.getState().pdfLayouts).toEqual({});
    await restarted.getState().loadPdfLayout(pdfId);
    expect(restarted.getState().pdfLayouts[pdfId]).toEqual(twoPage);
  });

  it('opens a new PDF in the last saved display and zoom, but its own rotation and cover', async () => {
    const { store, open } = await setup();
    const firstId = await open();
    await store.getState().savePdfLayout(firstId, twoPage);
    const secondId = await open();
    await store.getState().loadPdfLayout(secondId);
    expect(store.getState().pdfLayouts[secondId]).toEqual({
      ...DEFAULT_PDF_LAYOUT,
      displayMode: 'two-page',
      zoomMode: 'custom',
      scale: 1.5,
    });
    // The first keeps the whole layout it saved.
    expect(store.getState().pdfLayouts[firstId]).toEqual(twoPage);
  });

  it('keeps an inherited layout after the PDF it came from changes', async () => {
    const { backend, store, open } = await setup();
    const firstId = await open();
    await store.getState().savePdfLayout(firstId, twoPage);
    const secondId = await open();
    await store.getState().loadPdfLayout(secondId);
    store.getState().closeDocument(secondId);
    await store.getState().savePdfLayout(firstId, { ...twoPage, displayMode: 'continuous' });

    await store.getState().reopenRecentDocument(secondId);
    await store.getState().loadPdfLayout(secondId);
    expect(store.getState().pdfLayouts[secondId]?.displayMode).toBe('two-page');
    await expect(backend.getPdfLayout(secondId)).resolves.toMatchObject({
      displayMode: 'two-page',
    });
  });

  it('does not cache a layout that finishes loading after its tab closed', async () => {
    const { backend, store, open } = await setup();
    const pdfId = await open();
    let resolve: (layout: PdfLayout) => void = () => {};
    vi.spyOn(backend, 'getPdfLayout').mockReturnValueOnce(
      new Promise<PdfLayout>((done) => {
        resolve = done;
      }),
    );
    const loading = store.getState().loadPdfLayout(pdfId);
    store.getState().closeDocument(pdfId);
    resolve(twoPage);
    await loading;
    expect(store.getState().pdfLayouts[pdfId]).toBeUndefined();
  });

  it('drops a closed tab’s layout so reopening reads the saved one', async () => {
    const { backend, store, open } = await setup();
    const pdfId = await open();
    await store.getState().savePdfLayout(pdfId, twoPage);
    // Another window or a failed save could leave the backend different.
    await backend.savePdfLayout(pdfId, { ...twoPage, rotation: 90 });

    store.getState().closeDocument(pdfId);
    expect(store.getState().pdfLayouts[pdfId]).toBeUndefined();
    await store.getState().reopenRecentDocument(pdfId);
    await store.getState().loadPdfLayout(pdfId);
    expect(store.getState().pdfLayouts[pdfId]?.rotation).toBe(90);
  });

  it('opens in the default layout and reports the error when loading fails', async () => {
    const { backend, store, open } = await setup();
    const pdfId = await open();
    vi.spyOn(backend, 'getPdfLayout').mockRejectedValueOnce({
      code: 'database',
      message: 'disk I/O error',
    });
    await store.getState().loadPdfLayout(pdfId);
    expect(store.getState().pdfLayouts[pdfId]).toEqual(DEFAULT_PDF_LAYOUT);
    expect(store.getState().error).toContain('disk I/O error');
  });

  it('rejects what core rejects', async () => {
    const { backend, store, open } = await setup();
    const pdfId = await open();
    await open(); // second.pdf
    const txtId = await open();
    await expect(backend.savePdfLayout(pdfId, { ...twoPage, scale: 9 })).rejects.toMatchObject({
      code: 'invalid_layout',
    });
    await expect(
      backend.savePdfLayout(pdfId, { ...twoPage, rotation: 45 as PdfLayout['rotation'] }),
    ).rejects.toMatchObject({ code: 'invalid_layout' });
    await expect(backend.getPdfLayout(txtId)).rejects.toMatchObject({ code: 'invalid_layout' });
    await expect(backend.getPdfLayout('missing')).rejects.toMatchObject({ code: 'not_found' });

    // A failed save reaches the error banner.
    await store.getState().savePdfLayout(pdfId, { ...twoPage, scale: 9 });
    expect(store.getState().error).toContain('scale');
  });
});

describe('card deletion, undo, and pane layout persistence (#116, #119)', () => {
  it('deletes a card atomically, re-roots children, preserves highlights, and restores on undo', async () => {
    const backend = createMemoryBackend({
      library: { '/books/test.txt': new TextEncoder().encode('parent child') },
    });
    const store = createStudySyncStore(backend);
    const state = () => store.getState();
    await state().initialize();
    await state().openDocument();
    const docId = state().activeDocumentId as string;

    state().setSelection({
      documentId: docId,
      anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 6, lineIndex: 0 },
      text: 'parent',
      imagePng: null,
    });
    await state().excerptSelection();
    const parentNode = state().nodes[0];
    expect(parentNode).toBeDefined();
    state().selectNode(parentNode?.id as string);

    state().setSelection({
      documentId: docId,
      anchor: { format: 'txt', startByteOffset: 7, endByteOffset: 12, lineIndex: 0 },
      text: 'child',
      imagePng: null,
    });
    await state().excerptSelection();
    const childNode = state().nodes[1];
    expect(childNode?.parentNodeId).toBe(parentNode?.id);

    await state().updateCard(parentNode?.cardId as string, {
      title: 'Parent',
      markdownNotes: 'Key insight',
      tags: ['core'],
    });
    state().selectNode(parentNode?.id as string);

    await state().removeCard(parentNode?.cardId as string);
    expect(state().cards.map((c) => c.id)).toEqual([childNode?.cardId]);
    expect(state().nodes).toHaveLength(1);
    expect(state().nodes[0]?.parentNodeId).toBeNull();
    expect(state().edges).toEqual([]);
    expect(state().annotations).toHaveLength(2);
    expect(state().selectedNodeId).toBeNull();
    expect(state().deletionOrder.at(-1)).toBe('card');

    const restored = await state().undoRemoveCard();
    expect(restored?.card).toMatchObject({
      title: 'Parent',
      markdownNotes: 'Key insight',
      tags: ['core'],
    });
    expect(state().cards).toHaveLength(2);
    expect(state().nodes).toHaveLength(2);
    expect(state().nodes.find((n) => n.id === childNode?.id)?.parentNodeId).toBe(parentNode?.id);
    expect(state().edges).toHaveLength(1);
  });

  it('waits for an in-flight card delete before restoring on quick undo, and rolls back on failure', async () => {
    const backend = createMemoryBackend({
      library: { '/books/test.txt': new TextEncoder().encode('hello') },
    });
    const store = createStudySyncStore(backend);
    const state = () => store.getState();
    await state().initialize();
    await state().openDocument();
    const docId = state().activeDocumentId as string;

    state().setSelection({
      documentId: docId,
      anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 5, lineIndex: 0 },
      text: 'hello',
      imagePng: null,
    });
    await state().excerptSelection();
    const cardId = state().cards[0]?.id as string;

    let finishDelete = () => {};
    const realDelete = backend.deleteCard.bind(backend);
    vi.spyOn(backend, 'deleteCard').mockImplementationOnce(
      (id) =>
        new Promise((resolve, reject) => {
          finishDelete = () => void realDelete(id).then(resolve, reject);
        }),
    );
    const restoreSpy = vi.spyOn(backend, 'restoreCard');

    const removing = state().removeCard(cardId);
    const undoing = state().undoRemoveCard();
    await Promise.resolve();
    expect(restoreSpy).not.toHaveBeenCalled();

    finishDelete();
    await Promise.all([removing, undoing]);
    expect(restoreSpy).toHaveBeenCalledWith(cardId);
    expect(state().cards.map((c) => c.id)).toEqual([cardId]);

    // Backend failure rolls back cleanly without leaving undo history behind.
    vi.spyOn(backend, 'deleteCard').mockRejectedValueOnce(new Error('disk full'));
    await state().removeCard(cardId);
    expect(state().cards.map((c) => c.id)).toEqual([cardId]);
    expect(state().deletedCardHistory).toEqual([]);
    expect(state().error).toContain('disk full');
  });

  it('persists paneLayout across store re-initialization', async () => {
    const backend = createMemoryBackend();
    const first = createStudySyncStore(backend);
    await first.getState().initialize();
    first.getState().setPaneLayout({
      mindMapOpen: true,
      inspectorOpen: true,
      mindMapSize: 42,
      inspectorSize: 25,
    });
    // Allow async saveWorkspaceSession to complete.
    await Promise.resolve();

    const second = createStudySyncStore(backend);
    await second.getState().initialize();
    expect(second.getState().paneLayout).toEqual({
      mindMapOpen: true,
      inspectorOpen: true,
      mindMapSize: 42,
      inspectorSize: 25,
    });
  });

  it('picks an unoccupied position after deleting a middle root or sibling card (#116)', async () => {
    const backend = createMemoryBackend({
      library: { '/books/test.txt': new TextEncoder().encode('one two three four five six') },
    });
    const store = createStudySyncStore(backend);
    const state = () => store.getState();
    await state().initialize();
    await state().openDocument();
    const docId = state().activeDocumentId as string;

    const addExcerpt = async (text: string) => {
      state().setSelection({
        documentId: docId,
        anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 3, lineIndex: 0 },
        text,
        imagePng: null,
      });
      await state().excerptSelection();
      return state().nodes.at(-1)!;
    };

    // Three consecutive roots occupy distinct, non-overlapping positions (#128).
    const r1 = await addExcerpt('r1');
    const r2 = await addExcerpt('r2');
    const r3 = await addExcerpt('r3');
    expect(new Set([r1, r2, r3].map((n) => `${n.posX},${n.posY}`)).size).toBe(3);

    // Delete middle root r2, then add r4: must not collide with r1 or r3.
    await state().removeCard(r2.cardId);
    const r4 = await addExcerpt('r4');
    const rootPositions = [r1, r3, r4].map((n) => `${n.posX},${n.posY}`);
    expect(new Set(rootPositions).size).toBe(3);

    // Same for three siblings under r1: deleting middle child leaves an unoccupied slot
    // rather than colliding with the surviving third sibling.
    state().selectNode(r1.id);
    const c1 = await addExcerpt('c1');
    state().selectNode(r1.id);
    const c2 = await addExcerpt('c2');
    state().selectNode(r1.id);
    const c3 = await addExcerpt('c3');

    await state().removeCard(c2.cardId);
    state().selectNode(r1.id);
    const c4 = await addExcerpt('c4');
    const siblingPositions = [c1, c3, c4].map((n) => `${n.posX},${n.posY}`);
    expect(new Set(siblingPositions).size).toBe(3);
  });

  it('reports false from updateCard when the backend rejects the write (#117)', async () => {
    const backend = createMemoryBackend({
      library: { '/books/test.txt': new TextEncoder().encode('hello') },
    });
    const store = createStudySyncStore(backend);
    const state = () => store.getState();
    await state().initialize();
    await state().openDocument();
    const docId = state().activeDocumentId as string;
    state().setSelection({
      documentId: docId,
      anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 5, lineIndex: 0 },
      text: 'hello',
      imagePng: null,
    });
    await state().excerptSelection();
    const cardId = state().cards[0]?.id as string;

    vi.spyOn(backend, 'updateCard').mockRejectedValueOnce(new Error('disk full'));
    const failed = await state().updateCard(cardId, {
      title: null,
      markdownNotes: 'unsaved',
      tags: null,
    });
    expect(failed).toBe(false);
    expect(state().error).toContain('disk full');
    expect(state().cards[0]?.markdownNotes).toBe('');

    const succeeded = await state().updateCard(cardId, {
      title: null,
      markdownNotes: 'saved',
      tags: null,
    });
    expect(succeeded).toBe(true);
    expect(state().cards[0]?.markdownNotes).toBe('saved');
  });
});

describe('cursor write tracking, close-and-flush, and store refresh (#137)', () => {
  let backend: StudyBackend;
  let store: ReturnType<typeof createStudySyncStore>;

  const state = () => store.getState();

  const openDocument = async () => {
    await state().openDocument();
    return state().activeDocumentId as string;
  };

  beforeEach(async () => {
    backend = createMemoryBackend({
      library: Object.fromEntries(
        ['a.pdf', 'b.epub', 'c.txt', 'd.md'].map((name) => [
          `/test/${name}`,
          new TextEncoder().encode(`content:${name}`),
        ]),
      ),
    });
    store = createStudySyncStore(backend);
    await state().initialize();
  });

  it('flushCursorWrites waits until all in-flight updateDocumentCursor promises for that document settle', async () => {
    const docA = await openDocument();
    const docB = await openDocument();

    let resolveA1!: () => void;
    let resolveA2!: () => void;
    let resolveB!: () => void;
    const a1 = new Promise<void>((resolve) => {
      resolveA1 = resolve;
    });
    const a2 = new Promise<void>((resolve) => {
      resolveA2 = resolve;
    });
    const b1 = new Promise<void>((resolve) => {
      resolveB = resolve;
    });

    const calls: string[] = [];
    vi.spyOn(backend, 'updateDocumentCursor').mockImplementation((id) => {
      calls.push(id);
      if (id === docA && calls.filter((c) => c === docA).length === 1) return a1;
      if (id === docA) return a2;
      return b1;
    });

    state().reportCursor(docA, txtAnchor, 0.2);
    state().reportCursor(docA, { ...txtAnchor, startByteOffset: 1, endByteOffset: 4 }, 0.4);
    state().reportCursor(docB, txtAnchor, 0.5);

    let flushedA = false;
    const flushPromise = state()
      .flushCursorWrites(docA)
      .then(() => {
        flushedA = true;
      });

    await Promise.resolve();
    expect(flushedA).toBe(false);

    resolveA1();
    await Promise.resolve();
    expect(flushedA).toBe(false);

    resolveA2();
    await flushPromise;
    expect(flushedA).toBe(true);

    // Unrelated docB write is still pending and did not block docA.
    resolveB();
    await state().flushCursorWrites(docB);
  });

  it('closeDocumentAndFlush skips unmount wait when headless and awaits delayed cursor writes (T-31)', async () => {
    const docId = await openDocument();

    let resolveWrite!: () => void;
    const delayedWrite = new Promise<void>((resolve) => {
      resolveWrite = resolve;
    });
    vi.spyOn(backend, 'updateDocumentCursor').mockReturnValueOnce(delayedWrite);

    state().reportCursor(docId, txtAnchor, 0.3);

    let finished = false;
    const closing = state()
      .closeDocumentAndFlush(docId)
      .then(() => {
        finished = true;
      });

    // Document is closed synchronously and locked while flushing.
    expect(state().openDocumentIds).not.toContain(docId);
    expect(state().lockedDocumentIds).toContain(docId);

    // Reopen attempts are ignored while locked.
    await state().reopenRecentDocument(docId);
    await state().reopenClosedDocument();
    expect(state().openDocumentIds).not.toContain(docId);

    await Promise.resolve();
    expect(finished).toBe(false);

    resolveWrite();
    await closing;
    expect(finished).toBe(true);
    expect(state().lockedDocumentIds).not.toContain(docId);

    // Reopen works again once the lock is released.
    await state().reopenClosedDocument();
    expect(state().openDocumentIds).toContain(docId);
  });

  it('closeDocumentAndFlush waits for mounted viewer unmount before flushing its cursor write (T-31, R3-06)', async () => {
    const docId = await openDocument();
    const unregister = state().registerMountedViewer(docId);

    let resolveWrite!: () => void;
    const delayedWrite = new Promise<void>((resolve) => {
      resolveWrite = resolve;
    });
    const updateSpy = vi.spyOn(backend, 'updateDocumentCursor').mockReturnValueOnce(delayedWrite);

    let finished = false;
    const closing = state()
      .closeDocumentAndFlush(docId)
      .then(() => {
        finished = true;
      });

    expect(state().openDocumentIds).not.toContain(docId);
    await Promise.resolve();
    expect(finished).toBe(false);

    // Simulate React sibling order: <Viewer> cleanup reports cursor, then <UnmountSentinel> unregisters.
    state().reportCursor(docId, txtAnchor, 0.75);
    unregister();

    await Promise.resolve();
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(finished).toBe(false);

    resolveWrite();
    await closing;
    expect(finished).toBe(true);
  });

  it('concurrent closeDocumentAndFlush calls both block until viewer unmounts and cursor write settles', async () => {
    const docId = await openDocument();
    const unregister = state().registerMountedViewer(docId);

    let resolveWrite!: () => void;
    const delayedWrite = new Promise<void>((resolve) => {
      resolveWrite = resolve;
    });
    const updateSpy = vi.spyOn(backend, 'updateDocumentCursor').mockReturnValueOnce(delayedWrite);

    let firstFinished = false;
    let secondFinished = false;
    const first = state()
      .closeDocumentAndFlush(docId)
      .then(() => {
        firstFinished = true;
      });
    const second = state()
      .closeDocumentAndFlush(docId)
      .then(() => {
        secondFinished = true;
      });

    await Promise.resolve();
    expect(firstFinished).toBe(false);
    expect(secondFinished).toBe(false);
    expect(state().lockedDocumentIds).toContain(docId);

    // Viewer unmounts, reports cursor, then UnmountSentinel unregisters.
    state().reportCursor(docId, txtAnchor, 0.8);
    unregister();

    await Promise.resolve();
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(firstFinished).toBe(false);
    expect(secondFinished).toBe(false);

    resolveWrite();
    await Promise.all([first, second]);
    expect(firstFinished).toBe(true);
    expect(secondFinished).toBe(true);
    expect(state().lockedDocumentIds).not.toContain(docId);
  });

  it('blocks file-picker open, dropped files, activate, and jump paths while a document lock is held', async () => {
    const docId = await openDocument();
    const lockedDoc = state().documents.find((d) => d.id === docId)!;
    const otherDocId = await openDocument();
    const otherDoc = state().documents.find((d) => d.id === otherDocId)!;

    // Seed an annotation, card/node, and bookmark on the locked document to test jump paths too.
    state().setSelection({
      documentId: docId,
      anchor: pdfAnchor as ReaderSelection['anchor'],
      text: 'Locked excerpt',
      imagePng: null,
    });
    await state().excerptSelection();
    const annotationId = state().annotations.find((a) => a.documentId === docId)!.id;
    const nodeId = state().nodes[0]!.id;
    const bookmark = await state().addBookmark(docId, pdfAnchor as ReaderSelection['anchor'], 'BM');

    state().closeDocument(docId);
    expect(state().openDocumentIds).toEqual([otherDocId]);
    expect(state().activeDocumentId).toBe(otherDocId);

    const pickSpy = vi.spyOn(backend, 'pickDocument').mockResolvedValue({ document: lockedDoc });
    const dropSpy = vi
      .spyOn(backend, 'dropFiles')
      .mockResolvedValue({ documents: [lockedDoc, otherDoc], errors: [] });

    await state().withDocumentLock(docId, async () => {
      // File picker returning the locked document must not reopen or activate it.
      await state().openDocument();
      expect(state().openDocumentIds).not.toContain(docId);
      expect(state().activeDocumentId).toBe(otherDocId);

      // Dropped files containing the locked document must not reopen or activate it.
      await state().dropFiles([new File(['data'], 'locked.pdf')]);
      expect(state().openDocumentIds).not.toContain(docId);
      expect(state().activeDocumentId).toBe(otherDocId);

      // Direct activate and jump paths must also be blocked while locked.
      state().activateDocument(docId);
      state().jumpToAnnotation(annotationId);
      state().jumpToNode(nodeId);
      if (bookmark) state().jumpToBookmark(bookmark.id);
      expect(state().openDocumentIds).not.toContain(docId);
      expect(state().activeDocumentId).toBe(otherDocId);
    });

    // Once the lock is released, file-picker open reopens and activates the document normally.
    await state().openDocument();
    expect(state().openDocumentIds).toContain(docId);
    expect(state().activeDocumentId).toBe(docId);

    pickSpy.mockRestore();
    dropSpy.mockRestore();
  });

  it('withDocumentLock blocks reopenRecentDocument and reopenClosedDocument across a close-and-apply sequence', async () => {
    const docId = await openDocument();
    state().closeDocument(docId);

    await state().withDocumentLock(docId, async () => {
      expect(state().lockedDocumentIds).toContain(docId);
      await state().reopenRecentDocument(docId);
      await state().reopenClosedDocument();
      expect(state().openDocumentIds).not.toContain(docId);
    });

    expect(state().lockedDocumentIds).not.toContain(docId);
    await state().reopenClosedDocument();
    expect(state().openDocumentIds).toContain(docId);
  });

  it('invalidates an in-flight reopenRecentDocument when a lock is acquired and released before its stale response returns', async () => {
    const docId = await openDocument();
    const oldAnchor = {
      format: 'pdf' as const,
      pageIndex: 1,
      rects: [{ x: 0, y: 0.1, width: 0.5, height: 0.05 }],
    };
    const syncedAnchor = {
      format: 'pdf' as const,
      pageIndex: 9,
      rects: [{ x: 0, y: 0.4, width: 0.5, height: 0.05 }],
    };

    await backend.updateDocumentCursor(docId, oldAnchor, 0.1);
    await state().refreshDocument(docId);
    state().closeDocument(docId);

    // Capture the pre-sync snapshot and delay touchDocumentOpened so sync can
    // acquire the lock, apply new progress, refresh the store, and unlock first.
    const staleSnapshot = {
      ...state().documents.find((d) => d.id === docId)!,
      lastOpenedAt: '2026-11-20T12:00:00Z',
    };
    let resolveStaleTouch!: (doc: StudyDocument) => void;
    const touchSpy = vi.spyOn(backend, 'touchDocumentOpened').mockImplementationOnce(
      () =>
        new Promise<StudyDocument>((resolve) => {
          resolveStaleTouch = resolve;
        }),
    );

    const staleReopen = state().reopenRecentDocument(docId);
    await Promise.resolve();

    // Sync runs end-to-end (lock -> update DB -> refresh store -> unlock) while
    // the old reopenRecentDocument request is still in flight.
    await state().withDocumentLock(docId, async () => {
      await backend.updateDocumentCursor(docId, syncedAnchor, 0.9);
      await state().refreshDocument(docId);
    });
    expect(state().lockedDocumentIds).not.toContain(docId);
    expect(state().documents.find((d) => d.id === docId)?.lastCursorAnchor).toEqual(syncedAnchor);

    // Now the stale response returns after the lock has already been released.
    resolveStaleTouch(staleSnapshot);
    await staleReopen;

    // The stale snapshot must not overwrite the synced progress or reopen the tab.
    expect(state().documents.find((d) => d.id === docId)?.lastCursorAnchor).toEqual(syncedAnchor);
    expect(state().documents.find((d) => d.id === docId)?.lastProgress).toBe(0.9);
    expect(state().openDocumentIds).not.toContain(docId);

    touchSpy.mockRestore();

    // A fresh reopen after sync succeeds with the synced progress intact.
    await state().reopenRecentDocument(docId);
    expect(state().openDocumentIds).toContain(docId);
    expect(state().documents.find((d) => d.id === docId)?.lastCursorAnchor).toEqual(syncedAnchor);
  });

  it('invalidates stale file-picker and browser drop snapshots when a lock is acquired and released in flight', async () => {
    const docId = await openDocument();
    const oldAnchor = {
      format: 'pdf' as const,
      pageIndex: 1,
      rects: [{ x: 0, y: 0.1, width: 0.5, height: 0.05 }],
    };
    const syncedAnchor = {
      format: 'pdf' as const,
      pageIndex: 7,
      rects: [{ x: 0, y: 0.3, width: 0.5, height: 0.05 }],
    };

    await backend.updateDocumentCursor(docId, oldAnchor, 0.15);
    await state().refreshDocument(docId);
    state().closeDocument(docId);
    const staleSnapshot = { ...state().documents.find((d) => d.id === docId)! };

    // 1) File picker starts before sync, returns stale snapshot after sync unlocks.
    let resolvePick!: (result: { document: StudyDocument } | null) => void;
    const pickSpy = vi.spyOn(backend, 'pickDocument').mockImplementationOnce(
      () =>
        new Promise<{ document: StudyDocument } | null>((resolve) => {
          resolvePick = resolve;
        }),
    );

    const stalePick = state().openDocument();
    await Promise.resolve();

    await state().withDocumentLock(docId, async () => {
      await backend.updateDocumentCursor(docId, syncedAnchor, 0.75);
      await state().refreshDocument(docId);
    });
    expect(state().lockedDocumentIds).not.toContain(docId);

    resolvePick({ document: staleSnapshot });
    await stalePick;

    expect(state().documents.find((d) => d.id === docId)?.lastCursorAnchor).toEqual(syncedAnchor);
    expect(state().documents.find((d) => d.id === docId)?.lastProgress).toBe(0.75);
    expect(state().openDocumentIds).not.toContain(docId);

    // 2) Browser drop starts before a second sync, returns stale snapshot after sync unlocks.
    const newerAnchor = {
      format: 'pdf' as const,
      pageIndex: 12,
      rects: [{ x: 0, y: 0.6, width: 0.5, height: 0.05 }],
    };
    let resolveDrop!: (result: Awaited<ReturnType<StudyBackend['dropFiles']>>) => void;
    const dropSpy = vi.spyOn(backend, 'dropFiles').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDrop = resolve;
        }),
    );

    const staleDrop = state().dropFiles([new File(['data'], 'a.pdf')]);
    await Promise.resolve();

    await state().withDocumentLock(docId, async () => {
      await backend.updateDocumentCursor(docId, newerAnchor, 0.92);
      await state().refreshDocument(docId);
    });

    resolveDrop({ documents: [staleSnapshot], errors: [] });
    await staleDrop;

    expect(state().documents.find((d) => d.id === docId)?.lastCursorAnchor).toEqual(newerAnchor);
    expect(state().documents.find((d) => d.id === docId)?.lastProgress).toBe(0.92);
    expect(state().openDocumentIds).not.toContain(docId);

    // A fresh file-picker open after sync succeeds with the synced document.
    const freshSyncedDoc = { ...state().documents.find((d) => d.id === docId)! };
    pickSpy.mockResolvedValueOnce({ document: freshSyncedDoc });
    await state().openDocument();
    expect(state().openDocumentIds).toContain(docId);
    expect(state().documents.find((d) => d.id === docId)?.lastCursorAnchor).toEqual(newerAnchor);

    pickSpy.mockRestore();
    dropSpy.mockRestore();
  });

  it('prevents stale native onFileDrop snapshots from regressing synced progress', async () => {
    let emitDrop: ((event: FileDropEvent) => void) | undefined;
    const nativeBackend: StudyBackend = {
      ...backend,
      onFileDrop(listener) {
        emitDrop = listener;
        return () => undefined;
      },
    };
    const nativeStore = createStudySyncStore(nativeBackend);
    await nativeStore.getState().initialize();
    await nativeStore.getState().openDocument();
    const docId = nativeStore.getState().activeDocumentId as string;

    const oldAnchor = {
      format: 'pdf' as const,
      pageIndex: 2,
      rects: [{ x: 0, y: 0.2, width: 0.5, height: 0.05 }],
    };
    const syncedAnchor = {
      format: 'pdf' as const,
      pageIndex: 10,
      rects: [{ x: 0, y: 0.5, width: 0.5, height: 0.05 }],
    };

    await nativeBackend.updateDocumentCursor(docId, oldAnchor, 0.2);
    await nativeStore.getState().refreshDocument(docId);
    nativeStore.getState().closeDocument(docId);
    const staleSnapshot = { ...nativeStore.getState().documents.find((d) => d.id === docId)! };

    // Case 1: overlapping native drags (enter1 -> leave1 -> sync -> enter2 -> delayed drop1)
    // must never overwrite the synced progress with drop1's stale snapshot.
    emitDrop?.({ type: 'enter' });
    emitDrop?.({ type: 'leave' });
    await nativeStore.getState().withDocumentLock(docId, async () => {
      await nativeBackend.updateDocumentCursor(docId, syncedAnchor, 0.85);
      await nativeStore.getState().refreshDocument(docId);
    });
    // A second drag enters after sync unlocked, before the first drop payload arrives.
    emitDrop?.({ type: 'enter' });
    emitDrop?.({ type: 'drop', documents: [staleSnapshot], errors: [] });
    await Promise.resolve();
    await Promise.resolve();

    expect(nativeStore.getState().documents.find((d) => d.id === docId)?.lastCursorAnchor).toEqual(
      syncedAnchor,
    );
    expect(nativeStore.getState().documents.find((d) => d.id === docId)?.lastProgress).toBe(0.85);

    // Case 2: bare drop without preceding enter triggers a background refreshDocument that
    // reads old progress before a subsequent sync writes newer progress and unlocks.
    const newerAnchor = {
      format: 'pdf' as const,
      pageIndex: 14,
      rects: [{ x: 0, y: 0.7, width: 0.5, height: 0.05 }],
    };
    const beforeSecondSync = await nativeBackend.listDocuments();
    let resolveStaleRefresh!: (docs: StudyDocument[]) => void;
    const listSpy = vi.spyOn(nativeBackend, 'listDocuments').mockImplementationOnce(
      () =>
        new Promise<StudyDocument[]>((resolve) => {
          resolveStaleRefresh = resolve;
        }),
    );

    emitDrop?.({ type: 'drop', documents: [staleSnapshot], errors: [] });
    await Promise.resolve();

    // Next sync runs to completion while the drop-triggered refreshDocument is still in flight.
    await nativeStore.getState().withDocumentLock(docId, async () => {
      await nativeBackend.updateDocumentCursor(docId, newerAnchor, 0.95);
      await nativeStore.getState().refreshDocument(docId);
    });
    expect(nativeStore.getState().documents.find((d) => d.id === docId)?.lastCursorAnchor).toEqual(
      newerAnchor,
    );

    // Stale background refreshDocument returns with the pre-sync list; it must not regress state.
    resolveStaleRefresh(beforeSecondSync);
    await Promise.resolve();
    await Promise.resolve();

    expect(nativeStore.getState().documents.find((d) => d.id === docId)?.lastCursorAnchor).toEqual(
      newerAnchor,
    );
    expect(nativeStore.getState().documents.find((d) => d.id === docId)?.lastProgress).toBe(0.95);
    listSpy.mockRestore();
  });

  it('loads the authoritative moved filePath before opening a tab on native onFileDrop', async () => {
    let emitDrop: ((event: FileDropEvent) => void) | undefined;
    const nativeBackend: StudyBackend = {
      ...backend,
      onFileDrop(listener) {
        emitDrop = listener;
        return () => undefined;
      },
    };
    const nativeStore = createStudySyncStore(nativeBackend);
    await nativeStore.getState().initialize();
    await nativeStore.getState().openDocument(); // a.pdf
    await nativeStore.getState().openDocument(); // b.epub
    const epubId = nativeStore.getState().activeDocumentId as string;
    const originalEpub = nativeStore.getState().documents.find((d) => d.id === epubId)!;
    expect(originalEpub.format).toBe('epub');
    expect(originalEpub.filePath).toBe('/test/b.epub');

    nativeStore.getState().closeDocument(epubId);
    expect(nativeStore.getState().openDocumentIds).not.toContain(epubId);

    // Simulate the backend registering the moved EPUB at its new path.
    const movedEpub: StudyDocument = {
      ...originalEpub,
      filePath: '/moved/b.epub',
    };
    const existingDocs = await nativeBackend.listDocuments();
    let resolveList!: (docs: StudyDocument[]) => void;
    const listSpy = vi.spyOn(nativeBackend, 'listDocuments').mockImplementationOnce(
      () =>
        new Promise<StudyDocument[]>((resolve) => {
          resolveList = resolve;
        }),
    );

    emitDrop?.({ type: 'enter' });
    emitDrop?.({ type: 'leave' });
    emitDrop?.({ type: 'drop', documents: [movedEpub], errors: [] });

    // Must NOT open the tab synchronously while the store still holds the old path.
    expect(nativeStore.getState().openDocumentIds).not.toContain(epubId);
    expect(nativeStore.getState().documents.find((d) => d.id === epubId)?.filePath).toBe(
      '/test/b.epub',
    );

    // Once the authoritative DB record resolves, the tab opens directly on the new path.
    resolveList(existingDocs.map((d) => (d.id === epubId ? movedEpub : d)));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(nativeStore.getState().openDocumentIds).toContain(epubId);
    expect(nativeStore.getState().activeDocumentId).toBe(epubId);
    expect(nativeStore.getState().documents.find((d) => d.id === epubId)?.filePath).toBe(
      '/moved/b.epub',
    );
    expect(nativeStore.getState().relinkedNonceByDocumentId[epubId]).toBe(1);

    listSpy.mockRestore();
  });

  it('ignores an out-of-order earlier native drop listDocuments response so filePath does not regress', async () => {
    let emitDrop: ((event: FileDropEvent) => void) | undefined;
    const nativeBackend: StudyBackend = {
      ...backend,
      onFileDrop(listener) {
        emitDrop = listener;
        return () => undefined;
      },
    };
    const nativeStore = createStudySyncStore(nativeBackend);
    await nativeStore.getState().initialize();
    await nativeStore.getState().openDocument(); // a.pdf
    await nativeStore.getState().openDocument(); // b.epub
    const epubId = nativeStore.getState().activeDocumentId as string;
    const originalEpub = nativeStore.getState().documents.find((d) => d.id === epubId)!;
    nativeStore.getState().closeDocument(epubId);

    const existingDocs = await nativeBackend.listDocuments();
    const firstMoved: StudyDocument = { ...originalEpub, filePath: '/moved-first/b.epub' };
    const secondMoved: StudyDocument = { ...originalEpub, filePath: '/moved-second/b.epub' };

    let resolveFirst!: (docs: StudyDocument[]) => void;
    let resolveSecond!: (docs: StudyDocument[]) => void;
    const listSpy = vi
      .spyOn(nativeBackend, 'listDocuments')
      .mockImplementationOnce(
        () =>
          new Promise<StudyDocument[]>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<StudyDocument[]>((resolve) => {
            resolveSecond = resolve;
          }),
      );

    // Drop 1 starts, then Drop 2 starts before Drop 1's listDocuments() returns.
    emitDrop?.({ type: 'drop', documents: [firstMoved], errors: [] });
    emitDrop?.({ type: 'drop', documents: [secondMoved], errors: [] });

    // Second response arrives first -> opens directly on the latest path.
    resolveSecond(existingDocs.map((d) => (d.id === epubId ? secondMoved : d)));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(nativeStore.getState().openDocumentIds).toContain(epubId);
    expect(nativeStore.getState().documents.find((d) => d.id === epubId)?.filePath).toBe(
      '/moved-second/b.epub',
    );
    expect(nativeStore.getState().relinkedNonceByDocumentId[epubId]).toBe(1);

    // Earlier response arrives late -> must be discarded without regressing filePath.
    resolveFirst(existingDocs.map((d) => (d.id === epubId ? firstMoved : d)));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(nativeStore.getState().documents.find((d) => d.id === epubId)?.filePath).toBe(
      '/moved-second/b.epub',
    );
    expect(nativeStore.getState().relinkedNonceByDocumentId[epubId]).toBe(1);

    listSpy.mockRestore();
  });

  it('does not let a native drop arriving during a document lock invalidate the sync refreshDocument', async () => {
    let emitDrop: ((event: FileDropEvent) => void) | undefined;
    const nativeBackend: StudyBackend = {
      ...backend,
      onFileDrop(listener) {
        emitDrop = listener;
        return () => undefined;
      },
    };
    const nativeStore = createStudySyncStore(nativeBackend);
    await nativeStore.getState().initialize();
    await nativeStore.getState().openDocument(); // a.pdf
    const docId = nativeStore.getState().activeDocumentId as string;
    const staleSnapshot = { ...nativeStore.getState().documents.find((d) => d.id === docId)! };
    nativeStore.getState().closeDocument(docId);

    const syncedAnchor = {
      format: 'pdf' as const,
      pageIndex: 11,
      rects: [{ x: 0, y: 0.45, width: 0.5, height: 0.05 }],
    };

    let resolveSyncRefresh!: (docs: StudyDocument[]) => void;
    const realListDocuments = nativeBackend.listDocuments.bind(nativeBackend);
    const listSpy = vi.spyOn(nativeBackend, 'listDocuments').mockImplementationOnce(
      () =>
        new Promise<StudyDocument[]>((resolve) => {
          resolveSyncRefresh = resolve;
        }),
    );

    const syncTask = nativeStore.getState().withDocumentLock(docId, async () => {
      await nativeBackend.updateDocumentCursor(docId, syncedAnchor, 0.88);
      await nativeStore.getState().refreshDocument(docId);
    });
    await Promise.resolve();

    // A native drop for the locked document arrives while refreshDocument is in flight.
    emitDrop?.({ type: 'drop', documents: [staleSnapshot], errors: [] });
    expect(nativeStore.getState().openDocumentIds).not.toContain(docId);

    // Sync's own refreshDocument resolves and must still apply the synced progress.
    resolveSyncRefresh(await realListDocuments());
    await syncTask;

    expect(nativeStore.getState().documents.find((d) => d.id === docId)?.lastCursorAnchor).toEqual(
      syncedAnchor,
    );
    expect(nativeStore.getState().documents.find((d) => d.id === docId)?.lastProgress).toBe(0.88);
    expect(nativeStore.getState().openDocumentIds).not.toContain(docId);

    listSpy.mockRestore();
  });

  it('prevents an in-flight native drop response from overwriting a newer file-picker open path', async () => {
    let emitDrop: ((event: FileDropEvent) => void) | undefined;
    const nativeBackend: StudyBackend = {
      ...backend,
      onFileDrop(listener) {
        emitDrop = listener;
        return () => undefined;
      },
    };
    const nativeStore = createStudySyncStore(nativeBackend);
    await nativeStore.getState().initialize();
    await nativeStore.getState().openDocument(); // a.pdf
    await nativeStore.getState().openDocument(); // b.epub
    const epubId = nativeStore.getState().activeDocumentId as string;
    const originalEpub = nativeStore.getState().documents.find((d) => d.id === epubId)!;
    nativeStore.getState().closeDocument(epubId);

    const existingDocs = await nativeBackend.listDocuments();
    const dropOldPath: StudyDocument = { ...originalEpub, filePath: '/drop-old/b.epub' };
    const pickerNewPath: StudyDocument = { ...originalEpub, filePath: '/picker-new/b.epub' };

    let resolveDropList!: (docs: StudyDocument[]) => void;
    const listSpy = vi.spyOn(nativeBackend, 'listDocuments').mockImplementationOnce(
      () =>
        new Promise<StudyDocument[]>((resolve) => {
          resolveDropList = resolve;
        }),
    );
    const pickSpy = vi
      .spyOn(nativeBackend, 'pickDocument')
      .mockResolvedValueOnce({ document: pickerNewPath });

    // 1) Native drop starts and awaits listDocuments().
    emitDrop?.({ type: 'drop', documents: [dropOldPath], errors: [] });

    // 2) File picker opens the same book from its new path and finishes first.
    await nativeStore.getState().openDocument();
    expect(nativeStore.getState().openDocumentIds).toContain(epubId);
    expect(nativeStore.getState().documents.find((d) => d.id === epubId)?.filePath).toBe(
      '/picker-new/b.epub',
    );
    expect(nativeStore.getState().relinkedNonceByDocumentId[epubId]).toBe(1);

    // 3) Earlier native drop listDocuments() returns late with the old path -> must be discarded.
    resolveDropList(existingDocs.map((d) => (d.id === epubId ? dropOldPath : d)));
    await Promise.resolve();
    await Promise.resolve();

    expect(nativeStore.getState().documents.find((d) => d.id === epubId)?.filePath).toBe(
      '/picker-new/b.epub',
    );
    expect(nativeStore.getState().relinkedNonceByDocumentId[epubId]).toBe(1);

    listSpy.mockRestore();
    pickSpy.mockRestore();
  });

  it('reconciles a valid file-picker selection when a prior native drop completes while the picker is open', async () => {
    let emitDrop: ((event: FileDropEvent) => void) | undefined;
    const nativeBackend: StudyBackend = {
      ...backend,
      onFileDrop(listener) {
        emitDrop = listener;
        return () => undefined;
      },
    };
    const nativeStore = createStudySyncStore(nativeBackend);
    await nativeStore.getState().initialize();
    await nativeStore.getState().openDocument(); // a.pdf
    await nativeStore.getState().openDocument(); // b.epub
    const epubId = nativeStore.getState().activeDocumentId as string;
    const originalEpub = nativeStore.getState().documents.find((d) => d.id === epubId)!;
    nativeStore.getState().closeDocument(epubId);

    const existingDocs = await nativeBackend.listDocuments();
    const dropOldPath: StudyDocument = { ...originalEpub, filePath: '/drop-old/b.epub' };
    const pickerNewPath: StudyDocument = { ...originalEpub, filePath: '/picker-new/b.epub' };

    let resolveDropList!: (docs: StudyDocument[]) => void;
    let resolvePick!: (result: { document: StudyDocument } | null) => void;
    const listSpy = vi
      .spyOn(nativeBackend, 'listDocuments')
      .mockImplementationOnce(
        () =>
          new Promise<StudyDocument[]>((resolve) => {
            resolveDropList = resolve;
          }),
      )
      .mockImplementationOnce(async () =>
        existingDocs.map((d) => (d.id === epubId ? pickerNewPath : d)),
      );
    const pickSpy = vi.spyOn(nativeBackend, 'pickDocument').mockImplementationOnce(
      () =>
        new Promise<{ document: StudyDocument } | null>((resolve) => {
          resolvePick = resolve;
        }),
    );

    // 1) Prior native drop starts, then user opens the file picker.
    emitDrop?.({ type: 'drop', documents: [dropOldPath], errors: [] });
    const picking = nativeStore.getState().openDocument();

    // 2) Prior native drop finishes while the file picker dialog is still open,
    // advancing the document's refresh sequence.
    resolveDropList(existingDocs.map((d) => (d.id === epubId ? dropOldPath : d)));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(nativeStore.getState().documents.find((d) => d.id === epubId)?.filePath).toBe(
      '/drop-old/b.epub',
    );

    // 3) User selects the new path in the file picker; reconciliation re-reads
    // the authoritative DB row and applies /picker-new/b.epub.
    resolvePick({ document: pickerNewPath });
    await picking;

    expect(nativeStore.getState().openDocumentIds).toContain(epubId);
    expect(nativeStore.getState().documents.find((d) => d.id === epubId)?.filePath).toBe(
      '/picker-new/b.epub',
    );
    expect(nativeStore.getState().relinkedNonceByDocumentId[epubId]).toBe(2);

    listSpy.mockRestore();
    pickSpy.mockRestore();
  });

  it('refreshDocument upserts updated cursor, inserts newly imported docs, and clears missing status when filePath changes (T-32)', async () => {
    const docA = await openDocument();
    const docB = await openDocument();
    const originalA = state().documents.find((d) => d.id === docA)!;
    const originalB = state().documents.find((d) => d.id === docB)!;

    // Update cursor directly in backend (simulating a synced write).
    const syncedAnchor = {
      format: 'pdf' as const,
      pageIndex: 4,
      rects: [{ x: 0, y: 0.25, width: 0.5, height: 0.05 }],
    };
    await backend.updateDocumentCursor(docA, syncedAnchor, 0.8);

    const updated = await state().refreshDocument(docA);
    expect(updated?.lastCursorAnchor).toEqual(syncedAnchor);
    expect(state().documents.find((d) => d.id === docA)?.lastCursorAnchor).toEqual(syncedAnchor);
    expect(state().documents.find((d) => d.id === docB)).toEqual(originalB);

    // Insert a newly imported document not yet in store state.
    const imported = {
      ...originalA,
      id: 'doc-newly-imported',
      title: 'Synced Book',
      filePath: '/synced/book.pdf',
    };
    vi.spyOn(backend, 'listDocuments').mockResolvedValueOnce([
      ...(await backend.listDocuments()),
      imported,
    ]);
    await state().refreshDocument(imported.id);
    expect(state().documents.find((d) => d.id === imported.id)).toEqual(imported);

    // Missing document with unchanged filePath stays missing.
    store.setState((s) => ({
      documentSourceStatuses: {
        ...s.documentSourceStatuses,
        [docA]: {
          documentId: docA,
          state: 'missing',
          currentFileHash: null,
          fileSizeBytes: null,
        },
      },
    }));
    await state().refreshDocument(docA);
    expect(state().documentSourceStatuses[docA]?.state).toBe('missing');
    expect(state().relinkedNonceByDocumentId[docA] ?? 0).toBe(0);

    // Missing document whose filePath changed transitions to ok and bumps relinkedNonce.
    const restoredA = { ...originalA, filePath: '/restored/a.pdf', lastCursorAnchor: syncedAnchor };
    vi.spyOn(backend, 'listDocuments').mockResolvedValueOnce([restoredA, originalB]);
    await state().refreshDocument(docA);
    expect(state().documentSourceStatuses[docA]).toEqual({
      documentId: docA,
      state: 'ok',
      currentFileHash: restoredA.fileHash,
      fileSizeBytes: null,
    });
    expect(state().relinkedNonceByDocumentId[docA]).toBe(1);
    expect(state().documents.find((d) => d.id === docA)?.filePath).toBe('/restored/a.pdf');
  });

  it('refreshBookmarks replaces only the target document bookmarks without affecting others (T-32)', async () => {
    const docA = await openDocument();
    const docB = await openDocument();

    await state().addBookmark(docA, pdfAnchor as ReaderSelection['anchor'], 'Old A');
    await state().addBookmark(
      docB,
      { format: 'epub', cfiRange: 'epubcfi(/6/2!/4/2)', chapterHref: 'ch1.xhtml' },
      'Keep B',
    );
    const oldAId = state().bookmarks.find((b) => b.documentId === docA)!.id;
    const keepBId = state().bookmarks.find((b) => b.documentId === docB)!.id;

    // Mutate backend directly for docA without going through store actions.
    await backend.deleteBookmark(oldAId);
    const syncedA = await backend.createBookmark({
      documentId: docA,
      anchor: { format: 'pdf', pageIndex: 3, rects: [{ x: 0, y: 0, width: 1, height: 0.1 }] },
      label: 'Synced A',
    });

    await state().refreshBookmarks(docA);

    const aBookmarks = state().bookmarks.filter((b) => b.documentId === docA);
    const bBookmarks = state().bookmarks.filter((b) => b.documentId === docB);
    expect(aBookmarks.map((b) => b.id)).toEqual([syncedA.id]);
    expect(aBookmarks[0]?.label).toBe('Synced A');
    expect(bBookmarks.map((b) => b.id)).toEqual([keepBId]);
  });

  it('manages LAN sharing lifecycle and applies live share events', async () => {
    const docId = await openDocument();
    const interfaces = await state().loadLanInterfaces();
    expect(interfaces.length).toBeGreaterThan(0);

    const started = await state().startLanShare({
      documentIds: [docId],
      positions: true,
      bookmarks: true,
    });
    expect(started?.status.state).toBe('listening');
    expect(started?.pairingCode).toMatch(/^\d{6}$/);
    const firstCode = started?.pairingCode;

    const regenerated = await state().regenerateLanShareCode();
    expect(regenerated?.pairingCode).toMatch(/^\d{6}$/);
    expect(regenerated?.pairingCode).not.toBe(firstCode);

    await state().stopLanShare();
    expect(state().lanShare.snapshot.status.state).toBe('off');
    expect(state().lanShare.snapshot.lastStopReason).toBe('stoppedByUser');
  });

  it('refreshes documents, source statuses, and bookmarks per completed book during LAN import (T-32)', async () => {
    const remoteBytes = new TextEncoder().encode('Imported remote chapter text');
    const customBackend = createMemoryBackend({
      library: { '/local.txt': new TextEncoder().encode('Local book') },
      lanPeer: {
        pairingCode: '123456',
        books: [
          {
            title: 'Remote Synced Book',
            format: 'txt',
            extension: 'txt',
            bytes: remoteBytes,
            position: {
              anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 8, lineIndex: 0 },
              progress: 0.4,
            },
            bookmarks: [
              {
                anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 8, lineIndex: 0 },
                label: 'Opening',
              },
            ],
          },
        ],
      },
    });
    const customStore = createStudySyncStore(customBackend);
    await customStore.getState().initialize();

    const session = await customStore.getState().connectLanImport('192.168.1.25:49319', '123456');
    expect(session).not.toBeNull();
    expect(customStore.getState().lanImport.phase).toBe('catalog');
    expect(customStore.getState().lanImport.catalog).toHaveLength(1);

    const remoteBookId = customStore.getState().lanImport.catalog[0]!.bookId;
    const plan = await customStore.getState().planLanImport([remoteBookId]);
    expect(plan).not.toBeNull();
    expect(customStore.getState().lanImport.phase).toBe('preview');

    const report = await customStore.getState().executeLanImport(plan!.defaultDecisions);
    expect(report?.books[0]?.file).toEqual({ status: 'applied' });
    expect(customStore.getState().lanImport.phase).toBe('results');

    const importedDocId = report!.books[0]!.documentId!;
    // Store refreshed documents and bookmarks live without app restart (`T-32`).
    expect(customStore.getState().documents.some((d) => d.id === importedDocId)).toBe(true);
    expect(
      customStore
        .getState()
        .bookmarks.some((b) => b.documentId === importedDocId && b.label === 'Opening'),
    ).toBe(true);

    // Back to catalog keeps paired session alive (`R3-09`); disconnect ends it.
    await customStore.getState().backToLanImportCatalog();
    expect(customStore.getState().lanImport.phase).toBe('catalog');
    expect(customStore.getState().lanImport.session).not.toBeNull();

    await customStore.getState().disconnectLanImport();
    expect(customStore.getState().lanImport.phase).toBe('idle');
    expect(customStore.getState().lanImport.session).toBeNull();
  });

  it('preserves strict IpcError { code, message } on LAN import errors (R3-07)', async () => {
    const failingBackend = createMemoryBackend({
      lanPeer: {
        errors: {
          lanImportConnect: { code: 'lan_unreachable', message: 'connection refused' },
        },
      },
    });
    const failingStore = createStudySyncStore(failingBackend);
    await failingStore.getState().initialize();

    const session = await failingStore.getState().connectLanImport('192.168.1.25:49319', '123456');
    expect(session).toBeNull();
    expect(failingStore.getState().lanImport.error).toEqual({
      code: 'lan_unreachable',
      message: 'connection refused',
    });
  });

  it('prevents stale catalog/plan/execute responses from resurrecting a disconnected or replaced session while still refreshing committed books', async () => {
    const base = createMemoryBackend({ library: {} });
    let resolveSlowCatalog!: (books: Awaited<ReturnType<StudyBackend['lanImportCatalog']>>) => void;
    const disconnectedSessions: string[] = [];

    const slowCatalogBackend: StudyBackend = {
      ...base,
      lanImportConnect: vi
        .fn<StudyBackend['lanImportConnect']>()
        .mockResolvedValueOnce({
          sessionId: 'session-old',
          address: '192.168.1.25:49319',
          idleTimeoutSeconds: 600,
          permissions: { positions: true, bookmarks: true },
        })
        .mockResolvedValueOnce({
          sessionId: 'session-new',
          address: '192.168.1.30:49319',
          idleTimeoutSeconds: 600,
          permissions: { positions: true, bookmarks: true },
        }),
      lanImportCatalog: vi
        .fn<StudyBackend['lanImportCatalog']>()
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveSlowCatalog = resolve;
            }),
        )
        .mockResolvedValueOnce([]),
      lanImportDisconnect: vi.fn<StudyBackend['lanImportDisconnect']>(async (sessionId) => {
        disconnectedSessions.push(sessionId);
      }),
    };

    const s = createStudySyncStore(slowCatalogBackend);
    await s.getState().initialize();

    const oldConnectPromise = s.getState().connectLanImport('192.168.1.25:49319', '123456');
    // Wait a microtask for `lanImportConnect` to resolve and `lanImportCatalog` to start.
    await Promise.resolve();
    await Promise.resolve();

    // Disconnect while catalog is still in flight: must disconnect `session-old` and return to `idle`.
    await s.getState().disconnectLanImport();
    expect(disconnectedSessions).toEqual(['session-old']);
    expect(s.getState().lanImport.phase).toBe('idle');
    expect(s.getState().lanImport.session).toBeNull();

    // Immediately reconnect to a new session before the old catalog resolves.
    const newSession = await s.getState().connectLanImport('192.168.1.30:49319', '654321');
    expect(newSession?.sessionId).toBe('session-new');
    expect(s.getState().lanImport.session?.sessionId).toBe('session-new');

    // Now the stale catalog from `session-old` resolves — it must NOT overwrite `session-new`.
    resolveSlowCatalog([
      {
        bookId: 'a'.repeat(64),
        title: 'Stale Book',
        format: 'txt',
        rawFormat: 'txt',
        extension: 'txt',
        sizeBytes: 10,
        fileAvailable: true,
        hasPosition: false,
        bookmarkCount: 0,
        state: 'new',
        eligible: true,
        needsFileDownload: true,
        localDocumentId: null,
        localTitle: null,
      },
    ]);
    expect(await oldConnectPromise).toBeNull();
    expect(s.getState().lanImport.session?.sessionId).toBe('session-new');
    expect(s.getState().lanImport.catalog).toEqual([]);
  });

  it('recovers a missing managed document restored to the exact same filePath before book 2 finishes (T-32)', async () => {
    const book1Bytes = new TextEncoder().encode('Managed book restored to same path');
    const base = createMemoryBackend({
      library: { '/library/same-path.txt': book1Bytes },
    });
    const doc1 = (await base.pickDocument())!.document;
    let releaseBook2!: () => void;

    const customBackend: StudyBackend = {
      ...base,
      lanImportConnect: async () => ({
        sessionId: 'sess-1',
        address: '192.168.1.25:49319',
        idleTimeoutSeconds: 600,
        permissions: { positions: true, bookmarks: true },
      }),
      lanImportCatalog: async () => [],
      lanImportPlan: async () => ({
        planId: 'plan-1',
        summary: { books: [] },
        defaultDecisions: [],
      }),
      lanImportExecute: async (_input, onProgress) => {
        // Book 1 completes with the exact same `documentId` and `filePath`, and
        // even with `file.status === 'skipped'` (Rust `AlreadyPresent` branch).
        onProgress({
          phase: 'bookCompleted',
          bookId: doc1.fileHash,
          bookIndex: 0,
          totalBooks: 2,
          result: {
            bookId: doc1.fileHash,
            documentId: doc1.id,
            state: 'missingFile',
            file: { status: 'skipped' },
            position: { status: 'skipped' },
            bookmarks: { status: 'skipped' },
            bookmarkCounts: { inserted: 0, existing: 0, skipped: 0 },
          },
        });
        // Book 2 stays in flight while we assert Book 1 already recovered.
        await new Promise<void>((resolve) => {
          releaseBook2 = resolve;
        });
        return { books: [], cancelled: false };
      },
    };

    const s = createStudySyncStore(customBackend);
    await s.getState().initialize();
    // Simulate `doc1` currently showing SourceRecoveryDialog (`missing`) at `/library/same-path.txt`.
    s.setState((prev) => ({
      documentSourceStatuses: {
        ...prev.documentSourceStatuses,
        [doc1.id]: {
          documentId: doc1.id,
          state: 'missing',
          currentFileHash: null,
          fileSizeBytes: null,
        },
      },
    }));

    await s.getState().connectLanImport('192.168.1.25:49319', '123456');
    await s.getState().planLanImport([]);

    const execPromise = s.getState().executeLanImport([]);
    // Wait for Book 1's per-book refresh + verifyDocumentSource while Book 2 is still running.
    await vi.waitFor(() => {
      expect(s.getState().documentSourceStatuses[doc1.id]?.state).toBe('ok');
    });
    expect(s.getState().relinkedNonceByDocumentId[doc1.id]).toBe(1);
    expect(s.getState().lanImport.phase).toBe('importing');

    releaseBook2();
    await execPromise;
    expect(s.getState().lanImport.phase).toBe('results');
  });

  it('keeps planLanImport and executeLanImport alive when refreshLanImportCatalog runs concurrently', async () => {
    const base = createMemoryBackend({ library: {} });
    let resolvePlan!: (plan: Awaited<ReturnType<StudyBackend['lanImportPlan']>>) => void;
    let resolveExecute!: (report: Awaited<ReturnType<StudyBackend['lanImportExecute']>>) => void;

    const customBackend: StudyBackend = {
      ...base,
      lanImportConnect: async () => ({
        sessionId: 'sess-1',
        address: '192.168.1.25:49319',
        idleTimeoutSeconds: 600,
        permissions: { positions: true, bookmarks: true },
      }),
      lanImportCatalog: async () => [],
      lanImportPlan: () =>
        new Promise((resolve) => {
          resolvePlan = resolve;
        }),
      lanImportExecute: () =>
        new Promise((resolve) => {
          resolveExecute = resolve;
        }),
    };

    const s = createStudySyncStore(customBackend);
    await s.getState().initialize();
    await s.getState().connectLanImport('192.168.1.25:49319', '123456');

    // Refresh catalog while planning is in flight.
    const planPromise = s.getState().planLanImport(['a'.repeat(64)]);
    await s.getState().refreshLanImportCatalog();
    resolvePlan({
      planId: 'plan-1',
      summary: { books: [] },
      defaultDecisions: [],
    });
    const plan = await planPromise;
    expect(plan?.planId).toBe('plan-1');
    expect(s.getState().lanImport.phase).toBe('preview');
    expect(s.getState().lanImport.activeOperationId).toBeNull();

    // Refresh catalog while executing is in flight.
    const execPromise = s.getState().executeLanImport([]);
    await s.getState().refreshLanImportCatalog();
    resolveExecute({ books: [], cancelled: false });
    const report = await execPromise;
    expect(report?.cancelled).toBe(false);
    expect(s.getState().lanImport.phase).toBe('results');
    expect(s.getState().lanImport.activeOperationId).toBeNull();
  });

  it('refreshes newly imported books from report.books before publishing results when bookCompleted is late or absent', async () => {
    const importedBytes = new TextEncoder().encode('Report-first synced book');
    const base = createMemoryBackend({
      library: { '/library/report-first.txt': importedBytes },
    });
    const importedDoc = (await base.pickDocument())!.document;
    const progressSink: {
      cb: ((p: Parameters<Parameters<StudyBackend['lanImportExecute']>[1]>[0]) => void) | null;
    } = { cb: null };
    const listDocsSpy = vi.spyOn(base, 'listDocuments');

    const customBackend: StudyBackend = {
      ...base,
      lanImportConnect: async () => ({
        sessionId: 'sess-1',
        address: '192.168.1.25:49319',
        idleTimeoutSeconds: 600,
        permissions: { positions: true, bookmarks: true },
      }),
      lanImportCatalog: async () => [],
      lanImportPlan: async () => ({
        planId: 'plan-1',
        summary: { books: [] },
        defaultDecisions: [],
      }),
      lanImportExecute: async (_input, onProgress) => {
        progressSink.cb = onProgress;
        // Return report WITHOUT emitting `bookCompleted` first.
        return {
          books: [
            {
              bookId: importedDoc.fileHash,
              documentId: importedDoc.id,
              state: 'new',
              file: { status: 'applied' },
              position: { status: 'skipped' },
              bookmarks: { status: 'skipped' },
              bookmarkCounts: { inserted: 0, existing: 0, skipped: 0 },
            },
          ],
          cancelled: false,
        };
      },
    };

    const s = createStudySyncStore(customBackend);
    await s.getState().initialize();
    // Clear store's documents so `importedDoc` must be refreshed by `executeLanImport`.
    s.setState({ documents: [] });
    listDocsSpy.mockClear();

    await s.getState().connectLanImport('192.168.1.25:49319', '123456');
    await s.getState().planLanImport([]);
    await s.getState().executeLanImport([]);

    expect(s.getState().lanImport.phase).toBe('results');
    expect(s.getState().documents.some((d) => d.id === importedDoc.id)).toBe(true);
    expect(listDocsSpy).toHaveBeenCalledTimes(1);

    // Late `bookCompleted` for the same documentId is deduplicated and does not re-fetch.
    progressSink.cb?.({
      phase: 'bookCompleted',
      bookId: importedDoc.fileHash,
      bookIndex: 0,
      totalBooks: 1,
      result: {
        bookId: importedDoc.fileHash,
        documentId: importedDoc.id,
        state: 'new',
        file: { status: 'applied' },
        position: { status: 'skipped' },
        bookmarks: { status: 'skipped' },
        bookmarkCounts: { inserted: 0, existing: 0, skipped: 0 },
      },
    });
    expect(listDocsSpy).toHaveBeenCalledTimes(1);
  });

  it('does not let a stale LAN recovery verification overwrite a newer changed status', async () => {
    const bookBytes = new TextEncoder().encode('Original managed book');
    const base = createMemoryBackend({
      library: { '/library/managed.txt': bookBytes },
    });
    const doc = (await base.pickDocument())!.document;
    let resolveSlowLanVerify!: (
      status: Awaited<ReturnType<StudyBackend['verifyDocumentSource']>>,
    ) => void;
    let verifyCalls = 0;

    const customBackend: StudyBackend = {
      ...base,
      verifyDocumentSource: async (documentId) => {
        verifyCalls += 1;
        if (verifyCalls === 1) {
          // Slow LAN recovery verify returning stale `ok`.
          return new Promise((resolve) => {
            resolveSlowLanVerify = resolve;
          });
        }
        // Newer normal verification reporting `changed`.
        return {
          documentId,
          state: 'changed',
          currentFileHash: 'different-hash',
          fileSizeBytes: 99,
        };
      },
      lanImportConnect: async () => ({
        sessionId: 'sess-1',
        address: '192.168.1.25:49319',
        idleTimeoutSeconds: 600,
        permissions: { positions: true, bookmarks: true },
      }),
      lanImportCatalog: async () => [],
      lanImportPlan: async () => ({
        planId: 'plan-1',
        summary: { books: [] },
        defaultDecisions: [],
      }),
      lanImportExecute: async (_input, onProgress) => {
        onProgress({
          phase: 'bookCompleted',
          bookId: doc.fileHash,
          bookIndex: 0,
          totalBooks: 1,
          result: {
            bookId: doc.fileHash,
            documentId: doc.id,
            state: 'missingFile',
            file: { status: 'applied' },
            position: { status: 'skipped' },
            bookmarks: { status: 'skipped' },
            bookmarkCounts: { inserted: 0, existing: 0, skipped: 0 },
          },
        });
        return { books: [], cancelled: false };
      },
    };

    const s = createStudySyncStore(customBackend);
    await s.getState().initialize();
    s.setState((prev) => ({
      documentSourceStatuses: {
        ...prev.documentSourceStatuses,
        [doc.id]: {
          documentId: doc.id,
          state: 'missing',
          currentFileHash: null,
          fileSizeBytes: null,
        },
      },
    }));

    await s.getState().connectLanImport('192.168.1.25:49319', '123456');
    await s.getState().planLanImport([]);

    const execPromise = s.getState().executeLanImport([]);
    await vi.waitFor(() => {
      expect(verifyCalls).toBe(1);
    });

    // Normal verification runs and updates state to `changed` while LAN verify is pending.
    await s.getState().verifyDocumentSource(doc.id);
    expect(s.getState().documentSourceStatuses[doc.id]?.state).toBe('changed');

    // Now the stale LAN recovery verify resolves with `ok` — must NOT overwrite `changed`.
    resolveSlowLanVerify({
      documentId: doc.id,
      state: 'ok',
      currentFileHash: doc.fileHash,
      fileSizeBytes: bookBytes.byteLength,
    });
    await execPromise;
    expect(s.getState().documentSourceStatuses[doc.id]?.state).toBe('changed');
    expect(s.getState().relinkedNonceByDocumentId[doc.id] ?? 0).toBe(0);
  });

  it('ignores overlapping executeLanImport/planLanImport/backToLanImportCatalog calls while an import is active so cancel and final results stay intact', async () => {
    const base = createMemoryBackend({ library: {} });
    let resolveExecute!: (report: Awaited<ReturnType<StudyBackend['lanImportExecute']>>) => void;
    const executeSpy = vi.fn<StudyBackend['lanImportExecute']>(
      () =>
        new Promise((resolve) => {
          resolveExecute = resolve;
        }),
    );
    const planSpy = vi.fn<StudyBackend['lanImportPlan']>(async () => ({
      planId: 'plan-1',
      summary: { books: [] },
      defaultDecisions: [],
    }));
    const cancelledOpIds: string[] = [];

    const customBackend: StudyBackend = {
      ...base,
      lanImportConnect: async () => ({
        sessionId: 'sess-1',
        address: '192.168.1.25:49319',
        idleTimeoutSeconds: 600,
        permissions: { positions: true, bookmarks: true },
      }),
      lanImportCatalog: async () => [],
      lanImportPlan: planSpy,
      lanImportExecute: executeSpy,
      lanImportCancel: async (opId) => {
        cancelledOpIds.push(opId);
        return true;
      },
    };

    const s = createStudySyncStore(customBackend);
    await s.getState().initialize();
    await s.getState().connectLanImport('192.168.1.25:49319', '123456');
    await s.getState().planLanImport([]);
    planSpy.mockClear();

    const firstExec = s.getState().executeLanImport([]);
    const firstOpId = s.getState().lanImport.activeOperationId;
    expect(firstOpId).toBeTruthy();
    expect(s.getState().lanImport.phase).toBe('importing');

    // Duplicate execute, plan, and back-to-catalog while importing are all ignored synchronously.
    expect(await s.getState().executeLanImport([])).toBeNull();
    expect(await s.getState().planLanImport([])).toBeNull();
    await s.getState().backToLanImportCatalog();

    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(planSpy).toHaveBeenCalledTimes(0);
    expect(s.getState().lanImport.phase).toBe('importing');
    expect(s.getState().lanImport.activeOperationId).toBe(firstOpId);

    // Cancel still targets the first active operation, and releasing it finishes cleanly in `results`.
    expect(await s.getState().cancelLanImportOperation()).toBe(true);
    expect(cancelledOpIds).toEqual([firstOpId]);

    resolveExecute({ books: [], cancelled: true });
    const report = await firstExec;
    expect(report).toEqual({ books: [], cancelled: true });
    expect(s.getState().lanImport.phase).toBe('results');
    expect(s.getState().lanImport.activeOperationId).toBeNull();
  });

  it('coalesces concurrent disconnectLanImport calls, blocks connectLanImport during disconnecting, and drops late connects (#169)', async () => {
    const base = createMemoryBackend({ library: {} });
    let releaseDisconnect!: () => void;
    let resolveLateConnect!: (
      session: Awaited<ReturnType<StudyBackend['lanImportConnect']>>,
    ) => void;
    const disconnectedSessions: string[] = [];

    const backend: StudyBackend = {
      ...base,
      lanImportConnect: vi
        .fn<StudyBackend['lanImportConnect']>()
        .mockResolvedValueOnce({
          sessionId: 'sess-active',
          address: '192.168.1.25:49319',
          idleTimeoutSeconds: 600,
          permissions: { positions: true, bookmarks: true },
        })
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveLateConnect = resolve;
            }),
        ),
      lanImportCatalog: vi.fn<StudyBackend['lanImportCatalog']>().mockResolvedValue([]),
      lanImportDisconnect: vi.fn<StudyBackend['lanImportDisconnect']>(async (sessionId) => {
        disconnectedSessions.push(sessionId);
        if (sessionId === 'sess-active') {
          await new Promise<void>((resolve) => {
            releaseDisconnect = resolve;
          });
        }
      }),
    };

    const s = createStudySyncStore(backend);
    await s.getState().initialize();
    await s.getState().connectLanImport('192.168.1.25:49319', '123456');

    const d1 = s.getState().disconnectLanImport();
    const d2 = s.getState().disconnectLanImport();
    expect(s.getState().lanImport.phase).toBe('disconnecting');
    expect(s.getState().lanImport.session).toBeNull();
    expect(disconnectedSessions).toEqual(['sess-active']);

    // Connect attempts during `disconnecting` are rejected synchronously.
    expect(await s.getState().connectLanImport('192.168.1.99:49319', '654321')).toBeNull();
    expect(backend.lanImportConnect).toHaveBeenCalledTimes(1);

    releaseDisconnect();
    await Promise.all([d1, d2]);
    expect(s.getState().lanImport.phase).toBe('idle');
    expect(disconnectedSessions).toEqual(['sess-active']);

    // Now start a new connect, cancel/disconnect before it resolves, then let it resolve late.
    const inflightConnect = s.getState().connectLanImport('192.168.1.25:49319', '123456');
    const teardown = s.getState().disconnectLanImport();
    resolveLateConnect({
      sessionId: 'sess-late',
      address: '192.168.1.25:49319',
      idleTimeoutSeconds: 600,
      permissions: { positions: true, bookmarks: true },
    });
    expect(await inflightConnect).toBeNull();
    await teardown;

    expect(disconnectedSessions).toEqual(['sess-active', 'sess-late']);
    expect(s.getState().lanImport.session).toBeNull();
    expect(s.getState().lanImport.phase).toBe('idle');
  });

  it('promotes an existing highlight to MindMap without duplicating it, drains pending note edits, and reveals its card (#124)', async () => {
    const backend = createMemoryBackend({
      library: {
        '/docs/a.txt': new TextEncoder().encode('The quick brown fox jumps over the lazy dog'),
      },
    });
    const store = createStudySyncStore(backend);
    await store.getState().initialize();
    await store.getState().openDocument();
    const docId = store.getState().activeDocumentId!;

    store.getState().setSelection({
      documentId: docId,
      anchor: { format: 'txt', startByteOffset: 4, endByteOffset: 19, lineIndex: 0 },
      text: 'quick brown fox',
      imagePng: null,
    });
    const highlight = (await store.getState().createAnnotationFromSelection({
      color: '#fde047',
      style: 'highlight',
      note: 'Initial note',
    }))!;
    expect(store.getState().annotations).toHaveLength(1);
    expect(store.getState().cards).toHaveLength(0);

    // Pause an in-flight note update to verify excerptAnnotation drains it before creating the card.
    const origUpdate = backend.updateAnnotation.bind(backend);
    let releaseUpdate!: () => void;
    const updateGate = new Promise<void>((resolve) => {
      releaseUpdate = resolve;
    });
    vi.spyOn(backend, 'updateAnnotation').mockImplementationOnce(async (id, patch) => {
      await updateGate;
      return origUpdate(id, patch);
    });

    const updatePromise = store
      .getState()
      .updateAnnotation(highlight.id, { note: 'Updated note\nLine 2', color: null });
    const promotePromise = store.getState().excerptAnnotation(highlight.id);
    releaseUpdate();
    await Promise.all([updatePromise, promotePromise]);

    expect(store.getState().annotations).toHaveLength(1);
    expect(store.getState().cards).toHaveLength(1);
    expect(store.getState().nodes).toHaveLength(1);
    const card = store.getState().cards[0]!;
    const rootNode = store.getState().nodes[0]!;
    expect(card.title).toBe('quick brown fox');
    expect(card.markdownNotes).toBe('Updated note\nLine 2');
    expect(card.annotationIds).toEqual([highlight.id]);
    expect(store.getState().selectedNodeId).toBe(rootNode.id);
    expect(store.getState().revealRequest?.nodeId).toBe(rootNode.id);
    expect(store.getState().revealRequest?.openMindMap).toBeUndefined();

    // Nesting target applies to promoting an existing underline too.
    store.getState().selectNode(rootNode.id);
    store.getState().setSelection({
      documentId: docId,
      anchor: { format: 'txt', startByteOffset: 35, endByteOffset: 43, lineIndex: 0 },
      text: 'lazy dog',
      imagePng: null,
    });
    const underline = (await store.getState().createAnnotationFromSelection({
      color: '#86efac',
      style: 'underline',
    }))!;
    await store.getState().excerptAnnotation(underline.id);

    expect(store.getState().annotations).toHaveLength(2);
    expect(store.getState().cards).toHaveLength(2);
    expect(store.getState().edges).toHaveLength(1);
    expect(store.getState().edges[0]?.sourceNodeId).toBe(rootNode.id);
    expect(store.getState().lastExcerptParentTitle).toBe('quick brown fox');

    // showAnnotationCard selects the card and asks to open MindMap without changing nestingTargetNodeId.
    const childNode = store.getState().nodes[1]!;
    store.getState().selectNode(childNode.id);
    store.getState().showAnnotationCard(highlight.id);
    expect(store.getState().selectedNodeId).toBe(rootNode.id);
    expect(store.getState().nestingTargetNodeId).toBe(childNode.id);
    expect(store.getState().revealRequest).toMatchObject({
      nodeId: rootNode.id,
      openMindMap: true,
    });

    // Deleting and undoing the promoted highlight preserves card-source undo behaviour (#97/#112).
    await store.getState().removeAnnotation(highlight.id);
    expect(store.getState().cards.find((c) => c.id === card.id)?.annotationIds).toEqual([]);
    await store.getState().undoRemoveAnnotation();
    expect(store.getState().cards.find((c) => c.id === card.id)?.annotationIds).toEqual([
      highlight.id,
    ]);
  });

  it('blocks deleting an annotation while excerptAnnotation is in flight (before and after commit) and recovers on failure (#124)', async () => {
    const backend = createMemoryBackend({
      library: { '/docs/a.txt': new TextEncoder().encode('Alpha passage and beta passage') },
    });
    const store = createStudySyncStore(backend);
    await store.getState().initialize();
    await store.getState().openDocument();
    const docId = store.getState().activeDocumentId!;
    const notebookId = store.getState().notebook!.id;

    store.getState().setSelection({
      documentId: docId,
      anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 13, lineIndex: 0 },
      text: 'Alpha passage',
      imagePng: null,
    });
    const first = (await store.getState().createAnnotationFromSelection({ note: 'Note A' }))!;

    const origUpdate = backend.updateAnnotation.bind(backend);
    const origCreateCard = backend.createCardForAnnotation.bind(backend);
    const deleteSpy = vi.spyOn(backend, 'deleteAnnotation');

    // Phase 1: hold while draining a pending note edit (before backend card commit).
    let releaseUpdate!: () => void;
    const updateGate = new Promise<void>((resolve) => {
      releaseUpdate = resolve;
    });
    vi.spyOn(backend, 'updateAnnotation').mockImplementationOnce(async (id, patch) => {
      await updateGate;
      return origUpdate(id, patch);
    });

    // Phase 2: hold AFTER backend commits the card, before the response reaches the store.
    let cardCommitted!: () => void;
    const waitCardCommitted = new Promise<void>((resolve) => {
      cardCommitted = resolve;
    });
    let releaseCardResponse!: () => void;
    const cardResponseGate = new Promise<void>((resolve) => {
      releaseCardResponse = resolve;
    });
    vi.spyOn(backend, 'createCardForAnnotation').mockImplementationOnce(async (input) => {
      const created = await origCreateCard(input);
      cardCommitted();
      await cardResponseGate;
      return created;
    });

    const updatePromise = store
      .getState()
      .updateAnnotation(first.id, { note: 'Edited before commit', color: null });
    const promotePromise = store.getState().excerptAnnotation(first.id);

    // During pre-commit drain, excerptingAnnotationIds tracks `first.id` and removeAnnotation is blocked.
    expect(store.getState().excerptingAnnotationIds).toEqual([first.id]);
    await store.getState().removeAnnotation(first.id);
    expect(store.getState().annotations.some((a) => a.id === first.id)).toBe(true);
    expect(deleteSpy).not.toHaveBeenCalled();

    // Release note update; wait until backend commits the card while response is still paused.
    releaseUpdate();
    await updatePromise;
    await waitCardCommitted;

    // During post-commit response wait, removeAnnotation is STILL blocked (cannot skip confirmation or leave stale link).
    expect(store.getState().excerptingAnnotationIds).toEqual([first.id]);
    await store.getState().removeAnnotation(first.id);
    expect(store.getState().annotations.some((a) => a.id === first.id)).toBe(true);
    expect(deleteSpy).not.toHaveBeenCalled();

    // Release the response: card + link land atomically as excerptingAnnotationIds clears.
    releaseCardResponse();
    await promotePromise;

    expect(store.getState().excerptingAnnotationIds).toEqual([]);
    expect(store.getState().cards).toHaveLength(1);
    const cardId = store.getState().cards[0]!.id;
    expect(store.getState().cards[0]?.annotationIds).toEqual([first.id]);
    expect(store.getState().cards[0]?.markdownNotes).toBe('Edited before commit');

    // Now deleting (after UI card-source confirmation) keeps store and backend sources consistent.
    await store.getState().removeAnnotation(first.id);
    expect(deleteSpy).toHaveBeenCalledWith(first.id);
    expect(store.getState().cards.find((c) => c.id === cardId)?.annotationIds).toEqual([]);
    const graphAfterDelete = await backend.loadNotebookGraph(notebookId);
    expect(graphAfterDelete.cards.find((c) => c.id === cardId)?.annotationIds).toEqual([]);

    // Undo restores the original annotation id and card link in both store and backend.
    const restored = await store.getState().undoRemoveAnnotation();
    expect(restored?.id).toBe(first.id);
    expect(store.getState().cards.find((c) => c.id === cardId)?.annotationIds).toEqual([first.id]);
    const graphAfterUndo = await backend.loadNotebookGraph(notebookId);
    expect(graphAfterUndo.cards.find((c) => c.id === cardId)?.annotationIds).toEqual([first.id]);

    // Failure releases excerptingAnnotationIds so the reader can retry or delete.
    store.getState().setSelection({
      documentId: docId,
      anchor: { format: 'txt', startByteOffset: 18, endByteOffset: 30, lineIndex: 0 },
      text: 'beta passage',
      imagePng: null,
    });
    const second = (await store.getState().createAnnotationFromSelection())!;
    vi.spyOn(backend, 'createCardForAnnotation').mockRejectedValueOnce({
      code: 'database',
      message: 'disk full',
    });

    await store.getState().excerptAnnotation(second.id);
    expect(store.getState().excerptingAnnotationIds).toEqual([]);
    expect(store.getState().isExcerpting).toBe(false);
    expect(store.getState().error).toContain('disk full');

    // Can delete after failed promotion (or retry).
    await store.getState().removeAnnotation(second.id);
    expect(store.getState().annotations.some((a) => a.id === second.id)).toBe(false);
  });

  it('aborts excerptAnnotation when a queued note save fails, keeps the update queue healthy, and creates one card on retry (#124)', async () => {
    const backend = createMemoryBackend({
      library: { '/docs/a.txt': new TextEncoder().encode('The quick brown fox jumps') },
    });
    const store = createStudySyncStore(backend);
    await store.getState().initialize();
    await store.getState().openDocument();
    const docId = store.getState().activeDocumentId!;
    const notebookId = store.getState().notebook!.id;

    store.getState().setSelection({
      documentId: docId,
      anchor: { format: 'txt', startByteOffset: 4, endByteOffset: 19, lineIndex: 0 },
      text: 'quick brown fox',
      imagePng: null,
    });
    const highlight = (await store.getState().createAnnotationFromSelection({
      color: '#fde047',
      style: 'highlight',
      note: 'Original note',
    }))!;

    // 1. Pause note write, queue excerpt immediately, then fail the note write.
    let rejectUpdate!: (error: unknown) => void;
    const failingWrite = new Promise<Annotation>((_resolve, reject) => {
      rejectUpdate = reject;
    });
    vi.spyOn(backend, 'updateAnnotation').mockImplementationOnce(() => failingWrite);
    const createCardSpy = vi.spyOn(backend, 'createCardForAnnotation');

    const savePromise = store
      .getState()
      .updateAnnotation(highlight.id, { note: 'Revised note', color: null });
    const excerptPromise = store.getState().excerptAnnotation(highlight.id);

    rejectUpdate({ code: 'database', message: 'note write failed' });
    const [saved] = await Promise.all([savePromise, excerptPromise]);

    expect(saved).toBe(false);
    expect(store.getState().error).toContain('note write failed');
    expect(createCardSpy).not.toHaveBeenCalled();
    expect(store.getState().cards).toHaveLength(0);
    expect(store.getState().nodes).toHaveLength(0);
    expect(store.getState().revealRequest).toBeNull();
    expect(store.getState().isExcerpting).toBe(false);
    expect(store.getState().excerptingAnnotationIds).toEqual([]);
    const graphAfterFail = await backend.loadNotebookGraph(notebookId);
    expect(graphAfterFail.cards).toHaveLength(0);
    expect(graphAfterFail.nodes).toHaveLength(0);

    // 2. A color-only update queued behind a failing note save still runs, yet excerptAnnotation
    //    still aborts because the latest note save failed.
    let rejectSecondNote!: (error: unknown) => void;
    const secondFail = new Promise<Annotation>((_resolve, reject) => {
      rejectSecondNote = reject;
    });
    vi.spyOn(backend, 'updateAnnotation').mockImplementationOnce(() => secondFail);

    const failNoteP = store
      .getState()
      .updateAnnotation(highlight.id, { note: 'Revised note', color: null });
    const colorP = store
      .getState()
      .updateAnnotation(highlight.id, { note: null, color: '#86efac' });
    const abortedExcerptP = store.getState().excerptAnnotation(highlight.id);

    rejectSecondNote({ code: 'database', message: 'still locked' });
    const [noteOk, colorOk] = await Promise.all([failNoteP, colorP, abortedExcerptP]);
    expect(noteOk).toBe(false);
    expect(colorOk).toBe(true);
    expect(store.getState().annotations[0]?.color).toBe('#86efac');
    expect(store.getState().cards).toHaveLength(0);
    expect(store.getState().revealRequest).toBeNull();

    // 3. Retry saving the note and immediately excerpt: creates exactly one card with the revised note.
    const origUpdate = backend.updateAnnotation.bind(backend);
    let releaseRetry!: () => void;
    const retryGate = new Promise<void>((resolve) => {
      releaseRetry = resolve;
    });
    vi.spyOn(backend, 'updateAnnotation').mockImplementationOnce(async (id, patch) => {
      await retryGate;
      return origUpdate(id, patch);
    });

    const retrySaveP = store
      .getState()
      .updateAnnotation(highlight.id, { note: 'Revised note', color: null });
    const retryExcerptP = store.getState().excerptAnnotation(highlight.id);
    releaseRetry();
    const [retrySaved] = await Promise.all([retrySaveP, retryExcerptP]);

    expect(retrySaved).toBe(true);
    expect(store.getState().cards).toHaveLength(1);
    expect(store.getState().cards[0]?.markdownNotes).toBe('Revised note');
    expect(store.getState().cards[0]?.annotationIds).toEqual([highlight.id]);
    expect(store.getState().revealRequest?.nodeId).toBe(store.getState().nodes[0]?.id);
    const graphAfterRetry = await backend.loadNotebookGraph(notebookId);
    expect(graphAfterRetry.cards).toHaveLength(1);
    expect(graphAfterRetry.cards[0]?.markdownNotes).toBe('Revised note');
  });

  it('serializes concurrent excerptAnnotation calls without dropping queued items and keeps running after an error (#124)', async () => {
    const backend = createMemoryBackend({
      library: { '/docs/a.txt': new TextEncoder().encode('Alpha beta gamma passages') },
    });
    const store = createStudySyncStore(backend);
    await store.getState().initialize();
    await store.getState().openDocument();
    const docId = store.getState().activeDocumentId!;
    const notebookId = store.getState().notebook!.id;

    store.getState().setSelection({
      documentId: docId,
      anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 5, lineIndex: 0 },
      text: 'Alpha',
      imagePng: null,
    });
    const annA = (await store.getState().createAnnotationFromSelection({ note: 'Note A' }))!;

    store.getState().setSelection({
      documentId: docId,
      anchor: { format: 'txt', startByteOffset: 6, endByteOffset: 10, lineIndex: 0 },
      text: 'beta',
      imagePng: null,
    });
    const annB = (await store.getState().createAnnotationFromSelection({ note: 'Note B' }))!;

    store.getState().setSelection({
      documentId: docId,
      anchor: { format: 'txt', startByteOffset: 11, endByteOffset: 16, lineIndex: 0 },
      text: 'gamma',
      imagePng: null,
    });
    const annC = (await store.getState().createAnnotationFromSelection({ note: 'Note C' }))!;

    const origCreateCard = backend.createCardForAnnotation.bind(backend);
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    vi.spyOn(backend, 'createCardForAnnotation')
      .mockImplementationOnce(async (input) => {
        await firstGate;
        return origCreateCard(input);
      })
      .mockRejectedValueOnce({ code: 'database', message: 'transient error' });

    const pA = store.getState().excerptAnnotation(annA.id);
    const pB = store.getState().excerptAnnotation(annB.id);
    const pC = store.getState().excerptAnnotation(annC.id);
    // Duplicate call for an already-queued annotation is ignored.
    const pDup = store.getState().excerptAnnotation(annC.id);

    expect(store.getState().isExcerpting).toBe(true);
    expect(store.getState().excerptingAnnotationIds).toEqual([annA.id, annB.id, annC.id]);

    releaseFirst();
    await Promise.all([pA, pB, pC, pDup]);

    expect(store.getState().isExcerpting).toBe(false);
    expect(store.getState().excerptingAnnotationIds).toEqual([]);
    expect(store.getState().error).toContain('transient error');
    expect(store.getState().cards).toHaveLength(2);
    expect(store.getState().cards.some((c) => c.annotationIds.includes(annA.id))).toBe(true);
    expect(store.getState().cards.some((c) => c.annotationIds.includes(annC.id))).toBe(true);

    // Serialized cards do not stack at the exact same coordinates.
    const [nodeA, nodeC] = store.getState().nodes;
    expect(nodeA && nodeC && (nodeA.posX !== nodeC.posX || nodeA.posY !== nodeC.posY)).toBe(true);

    const graph = await backend.loadNotebookGraph(notebookId);
    expect(graph.cards).toHaveLength(2);
  });

  it('aborts a queued excerptAnnotation when a note save fails either before or after the queued task starts, ignoring trailing color edits, and succeeds on retry (#124)', async () => {
    const setupPair = async () => {
      const backend = createMemoryBackend({
        library: { '/docs/a.txt': new TextEncoder().encode('Alpha passage and beta passage') },
      });
      const store = createStudySyncStore(backend);
      await store.getState().initialize();
      await store.getState().openDocument();
      const docId = store.getState().activeDocumentId!;
      const notebookId = store.getState().notebook!.id;

      store.getState().setSelection({
        documentId: docId,
        anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 13, lineIndex: 0 },
        text: 'Alpha passage',
        imagePng: null,
      });
      const annA = (await store.getState().createAnnotationFromSelection({ note: 'Saved A1' }))!;

      store.getState().setSelection({
        documentId: docId,
        anchor: { format: 'txt', startByteOffset: 18, endByteOffset: 30, lineIndex: 0 },
        text: 'beta passage',
        imagePng: null,
      });
      const annB = (await store.getState().createAnnotationFromSelection({ note: 'Note B' }))!;
      return { backend, store, notebookId, annA, annB };
    };

    // 1. Failure settles BEFORE A's queued excerpt task reaches the head of excerptQueue (plus a trailing color edit).
    {
      const { backend, store, notebookId, annA, annB } = await setupPair();
      const origCreateCard = backend.createCardForAnnotation.bind(backend);
      let releaseB!: () => void;
      const bGate = new Promise<void>((resolve) => {
        releaseB = resolve;
      });
      vi.spyOn(backend, 'createCardForAnnotation').mockImplementationOnce(async (input) => {
        await bGate;
        return origCreateCard(input);
      });

      const pB = store.getState().excerptAnnotation(annB.id);
      const pA = store.getState().excerptAnnotation(annA.id);
      expect(store.getState().excerptingAnnotationIds).toEqual([annB.id, annA.id]);

      // While A is waiting behind B, a new note save on A fails and settles completely,
      // followed by a color-only update that succeeds.
      vi.spyOn(backend, 'updateAnnotation').mockRejectedValueOnce({
        code: 'database',
        message: 'note save failed while queued',
      });
      const noteOk = await store
        .getState()
        .updateAnnotation(annA.id, { note: 'Failed A2', color: null });
      expect(noteOk).toBe(false);
      const colorOk = await store
        .getState()
        .updateAnnotation(annA.id, { note: null, color: '#86efac' });
      expect(colorOk).toBe(true);

      // Release B: B lands, A observes the already-settled note failure and aborts without card or reveal.
      releaseB();
      await Promise.all([pB, pA]);

      expect(store.getState().isExcerpting).toBe(false);
      expect(store.getState().excerptingAnnotationIds).toEqual([]);
      expect(store.getState().cards).toHaveLength(1);
      expect(store.getState().cards[0]?.annotationIds).toEqual([annB.id]);
      const nodeB = store.getState().nodes[0]!;
      expect(store.getState().revealRequest?.nodeId).toBe(nodeB.id);
      const graphAfterAbort = await backend.loadNotebookGraph(notebookId);
      expect(graphAfterAbort.cards).toHaveLength(1);
      expect(graphAfterAbort.cards[0]?.annotationIds).toEqual([annB.id]);

      // Retry saving A's new note and excerpt A -> creates exactly one A card with the latest note.
      const retryOk = await store
        .getState()
        .updateAnnotation(annA.id, { note: 'Retried A2', color: null });
      expect(retryOk).toBe(true);
      await store.getState().excerptAnnotation(annA.id);
      const cardA = store.getState().cards.find((c) => c.annotationIds.includes(annA.id));
      expect(cardA?.markdownNotes).toBe('Retried A2');
      const graphAfterRetry = await backend.loadNotebookGraph(notebookId);
      expect(graphAfterRetry.cards.filter((c) => c.annotationIds.includes(annA.id))).toHaveLength(
        1,
      );
      expect(
        graphAfterRetry.cards.find((c) => c.annotationIds.includes(annA.id))?.markdownNotes,
      ).toBe('Retried A2');
    }

    // 2. Failure settles AFTER A's queued excerpt task starts running.
    {
      const { backend, store, notebookId, annA, annB } = await setupPair();
      const origCreateCard = backend.createCardForAnnotation.bind(backend);
      let releaseB!: () => void;
      const bGate = new Promise<void>((resolve) => {
        releaseB = resolve;
      });
      vi.spyOn(backend, 'createCardForAnnotation').mockImplementationOnce(async (input) => {
        await bGate;
        return origCreateCard(input);
      });

      const pB = store.getState().excerptAnnotation(annB.id);
      const pA = store.getState().excerptAnnotation(annA.id);

      let rejectNoteA!: (error: unknown) => void;
      vi.spyOn(backend, 'updateAnnotation').mockImplementationOnce(
        () =>
          new Promise<Annotation>((_resolve, reject) => {
            rejectNoteA = reject;
          }),
      );
      const failingSave = store
        .getState()
        .updateAnnotation(annA.id, { note: 'Pending fail A2', color: null });

      // Release B first so A starts draining `pendingAnnotationUpdates`, then fail A's note save.
      releaseB();
      await pB;
      const nodeB = store.getState().nodes[0]!;
      expect(store.getState().revealRequest?.nodeId).toBe(nodeB.id);

      rejectNoteA({ code: 'database', message: 'note save failed after start' });
      const [noteOk] = await Promise.all([failingSave, pA]);
      expect(noteOk).toBe(false);
      expect(store.getState().isExcerpting).toBe(false);
      expect(store.getState().excerptingAnnotationIds).toEqual([]);
      expect(store.getState().cards).toHaveLength(1);
      expect(store.getState().revealRequest?.nodeId).toBe(nodeB.id);
      const graphAfterAbort = await backend.loadNotebookGraph(notebookId);
      expect(graphAfterAbort.cards).toHaveLength(1);

      // Retry saving A and excerpt -> creates one A card with the latest note.
      expect(
        await store.getState().updateAnnotation(annA.id, { note: 'Final A2', color: null }),
      ).toBe(true);
      await store.getState().excerptAnnotation(annA.id);
      const graphAfterRetry = await backend.loadNotebookGraph(notebookId);
      expect(graphAfterRetry.cards.filter((c) => c.annotationIds.includes(annA.id))).toHaveLength(
        1,
      );
      expect(
        graphAfterRetry.cards.find((c) => c.annotationIds.includes(annA.id))?.markdownNotes,
      ).toBe('Final A2');
    }
  });

  describe('own cards (#186)', () => {
    it('creates a root own card, selects it, requests MindMap reveal and Inspector Title focus', async () => {
      const backend = createMemoryBackend();
      const store = createStudySyncStore(backend);
      await store.getState().initialize();

      const created = await store.getState().createOwnCard();
      expect(created).not.toBeNull();
      expect(created?.card.origin).toBe('own');
      expect(created?.card.title).toBe('Untitled card');
      expect(created?.card.annotationIds).toEqual([]);
      expect(created?.edge).toBeNull();

      const state = store.getState();
      expect(state.selectedNodeId).toBe(created?.node.id);
      expect(state.nestingTargetNodeId).toBeNull();
      expect(state.revealRequest).toMatchObject({
        nodeId: created?.node.id,
        openMindMap: true,
      });
      expect(state.inspectRequest).toMatchObject({
        nodeId: created?.node.id,
        focusField: 'title',
      });
    });

    it('nests a command-created own card under the active nesting target like an excerpt', async () => {
      const backend = createMemoryBackend();
      const store = createStudySyncStore(backend);
      await store.getState().initialize();

      const parent = (await store.getState().createOwnCard({ title: 'Why do habits stick?' }))!;
      store.getState().selectNode(parent.node.id);

      const child = (await store.getState().createOwnCard({ title: 'Reward loop' }))!;
      expect(child.card.origin).toBe('own');
      expect(child.node.parentNodeId).toBe(parent.node.id);
      expect(child.edge?.sourceNodeId).toBe(parent.node.id);
      expect(child.edge?.targetNodeId).toBe(child.node.id);
      expect(child.node.posX).toBeGreaterThan(parent.node.posX);
    });

    it('places an explicitly positioned own card where asked without overlapping existing cards', async () => {
      const backend = createMemoryBackend();
      const store = createStudySyncStore(backend);
      await store.getState().initialize();

      const first = (await store
        .getState()
        .createOwnCard({ title: 'First', position: { x: 200, y: 150 } }))!;
      expect(first.node.posX).toBe(200);
      expect(first.node.posY).toBe(150);

      // Asking for an overlapping spot shifts cleanly below the first card without overlap.
      const second = (await store
        .getState()
        .createOwnCard({ title: 'Second', position: { x: 220, y: 170 } }))!;
      expect(second.node.parentNodeId).toBeNull();
      expect(second.node.posY).toBeGreaterThanOrEqual(first.node.posY + 112 + 20);

      // Asking for a clear spot lands exactly where requested.
      const third = (await store
        .getState()
        .createOwnCard({ title: 'Third', position: { x: 600, y: 150 } }))!;
      expect(third.node.posX).toBe(600);
      expect(third.node.posY).toBe(150);
    });

    it('allows excerpts to nest under an own card and supports delete + Undo preserving origin', async () => {
      const backend = createMemoryBackend({
        library: {
          '/books/habits.txt': new TextEncoder().encode('Cue, craving, response, reward.'),
        },
      });
      const store = createStudySyncStore(backend);
      await store.getState().initialize();
      await store.getState().openDocument();
      const docId = store.getState().activeDocumentId!;

      const topic = (await store.getState().createOwnCard({ title: 'Why do habits stick?' }))!;
      store.getState().selectNode(topic.node.id);

      store.getState().setSelection({
        documentId: docId,
        anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 12, lineIndex: 0 },
        text: 'Cue, craving',
        imagePng: null,
      });
      await store.getState().excerptSelection();

      const excerptNode = store.getState().nodes.find((n) => n.id !== topic.node.id)!;
      expect(excerptNode.parentNodeId).toBe(topic.node.id);
      expect(
        store
          .getState()
          .edges.some((e) => e.sourceNodeId === topic.node.id && e.targetNodeId === excerptNode.id),
      ).toBe(true);

      // Deleting the own card re-roots the excerpt; Undo restores the own card with origin = 'own'.
      await store.getState().removeCard(topic.card.id);
      expect(store.getState().cards.some((c) => c.id === topic.card.id)).toBe(false);
      expect(store.getState().nodes.find((n) => n.id === excerptNode.id)?.parentNodeId).toBeNull();

      const restored = await store.getState().undoRemoveCard();
      expect(restored?.card.origin).toBe('own');
      expect(store.getState().cards.find((c) => c.id === topic.card.id)?.origin).toBe('own');
      expect(store.getState().nodes.find((n) => n.id === excerptNode.id)?.parentNodeId).toBe(
        topic.node.id,
      );
    });

    it('avoids overlapping offset roots and tall siblings when creating nested own cards, preserving existing coordinates and edges (#186)', async () => {
      const backend = createMemoryBackend();
      const store = createStudySyncStore(backend);
      await store.getState().initialize();
      const notebookId = store.getState().notebook!.id;

      const parent = (await store
        .getState()
        .createOwnCard({ title: 'Parent', position: { x: 40, y: 40 } }))!;
      // Place an offset root card 30 px above parent's default child slot (360, 40).
      const offsetRoot = (await store
        .getState()
        .createOwnCard({ title: 'Offset root', position: { x: 360, y: 10 } }))!;

      store.getState().selectNode(parent.node.id);
      const firstChild = (await store.getState().createOwnCard({ title: 'Child 1' }))!;

      // Mark Child 1 as taller than DEFAULT_CARD_SIZE.height (e.g., long notes/tags).
      store.getState().reportNodeSizes({
        [firstChild.node.id]: { width: DEFAULT_CARD_SIZE.width, height: 240 },
      });
      const secondChild = (await store.getState().createOwnCard({ title: 'Child 2' }))!;

      const graph = await backend.loadNotebookGraph(notebookId);
      const persistedParent = graph.nodes.find((n) => n.id === parent.node.id)!;
      const persistedOffset = graph.nodes.find((n) => n.id === offsetRoot.node.id)!;
      const persistedChild1 = graph.nodes.find((n) => n.id === firstChild.node.id)!;
      const persistedChild2 = graph.nodes.find((n) => n.id === secondChild.node.id)!;

      // Existing nodes keep their exact coordinates.
      expect({ x: persistedParent.posX, y: persistedParent.posY }).toEqual({ x: 40, y: 40 });
      expect({ x: persistedOffset.posX, y: persistedOffset.posY }).toEqual({ x: 360, y: 10 });

      // Rectangles never intersect.
      const rects = [
        { x: persistedParent.posX, y: persistedParent.posY, ...DEFAULT_CARD_SIZE },
        { x: persistedOffset.posX, y: persistedOffset.posY, ...DEFAULT_CARD_SIZE },
        { x: persistedChild1.posX, y: persistedChild1.posY, width: 240, height: 240 },
        { x: persistedChild2.posX, y: persistedChild2.posY, ...DEFAULT_CARD_SIZE },
      ];
      for (let i = 0; i < rects.length; i += 1) {
        for (let j = i + 1; j < rects.length; j += 1) {
          const a = rects[i]!;
          const b = rects[j]!;
          const overlaps =
            a.x < b.x + b.width &&
            a.x + a.width > b.x &&
            a.y < b.y + b.height &&
            a.y + a.height > b.y;
          expect(overlaps).toBe(false);
        }
      }

      // Parent-child links and edges are intact.
      expect(persistedChild1.parentNodeId).toBe(parent.node.id);
      expect(persistedChild2.parentNodeId).toBe(parent.node.id);
      expect(
        graph.edges.some(
          (e) => e.sourceNodeId === parent.node.id && e.targetNodeId === firstChild.node.id,
        ),
      ).toBe(true);
      expect(
        graph.edges.some(
          (e) => e.sourceNodeId === parent.node.id && e.targetNodeId === secondChild.node.id,
        ),
      ).toBe(true);
    });

    it('computes excerpt placement inside the queue so an excerpt triggered during an in-flight createCard never collides (#186)', async () => {
      const backend = createMemoryBackend({
        library: {
          '/books/habits.txt': new TextEncoder().encode('Cue, craving, response, reward.'),
        },
      });
      const store = createStudySyncStore(backend);
      await store.getState().initialize();
      await store.getState().openDocument();
      const docId = store.getState().activeDocumentId!;
      const notebookId = store.getState().notebook!.id;

      // 1) Empty graph: pause createCard, trigger excerptSelection, then release createCard.
      const originalCreateCard = backend.createCard.bind(backend);
      const createCardSpy = vi.spyOn(backend, 'createCard');
      const createExcerptSpy = vi.spyOn(backend, 'createExcerpt');
      let releaseFirstCard!: () => void;
      createCardSpy.mockImplementationOnce(async (input) => {
        await new Promise<void>((resolve) => {
          releaseFirstCard = resolve;
        });
        return originalCreateCard(input);
      });

      const ownPromise = store.getState().createOwnCard({ title: 'First own' });
      await vi.waitFor(() => expect(createCardSpy).toHaveBeenCalledTimes(1));

      store.getState().setSelection({
        documentId: docId,
        anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 12, lineIndex: 0 },
        text: 'Cue, craving',
        imagePng: null,
      });
      const excerptPromise = store.getState().excerptSelection();
      releaseFirstCard();
      await Promise.all([ownPromise, excerptPromise]);

      expect(createCardSpy).toHaveBeenCalledTimes(1);
      expect(createExcerptSpy).toHaveBeenCalledTimes(1);

      const graphAfterRoot = await backend.loadNotebookGraph(notebookId);
      expect(graphAfterRoot.nodes).toHaveLength(2);
      const ownNode = graphAfterRoot.nodes.find(
        (n) => graphAfterRoot.cards.find((c) => c.id === n.cardId)?.origin === 'own',
      )!;
      const excerptNode = graphAfterRoot.nodes.find((n) => n.id !== ownNode.id)!;
      const excerptCard = graphAfterRoot.cards.find((c) => c.id === excerptNode.cardId)!;
      const excerptAnn = graphAfterRoot.annotations.find(
        (a) => a.id === excerptCard.annotationIds[0],
      )!;

      expect(excerptAnn.documentId).toBe(docId);
      expect(excerptAnn.excerptText).toBe('Cue, craving');
      expect(excerptNode.parentNodeId).toBeNull();
      const rootOverlaps =
        ownNode.posX < excerptNode.posX + DEFAULT_CARD_SIZE.width &&
        ownNode.posX + DEFAULT_CARD_SIZE.width > excerptNode.posX &&
        ownNode.posY < excerptNode.posY + DEFAULT_CARD_SIZE.height &&
        ownNode.posY + DEFAULT_CARD_SIZE.height > excerptNode.posY;
      expect(rootOverlaps).toBe(false);

      // 2) Nested case: pause createCard under `ownNode`, trigger excerpt under `ownNode`,
      //    switch target away before releasing -> both nest under `ownNode` without overlapping.
      store.getState().selectNode(ownNode.id);
      let releaseNestedCard!: () => void;
      createCardSpy.mockImplementationOnce(async (input) => {
        await new Promise<void>((resolve) => {
          releaseNestedCard = resolve;
        });
        return originalCreateCard(input);
      });

      const nestedOwnPromise = store.getState().createOwnCard({ title: 'Nested own' });
      await vi.waitFor(() => expect(createCardSpy).toHaveBeenCalledTimes(2));

      store.getState().setSelection({
        documentId: docId,
        anchor: { format: 'txt', startByteOffset: 14, endByteOffset: 22, lineIndex: 0 },
        text: 'response',
        imagePng: null,
      });
      const nestedExcerptPromise = store.getState().excerptSelection();
      store.getState().selectNode(excerptNode.id);
      releaseNestedCard();
      const [nestedOwn] = await Promise.all([nestedOwnPromise, nestedExcerptPromise]);

      const graphAfterNested = await backend.loadNotebookGraph(notebookId);
      const nestedOwnNode = graphAfterNested.nodes.find((n) => n.id === nestedOwn!.node.id)!;
      const nestedExcerptCard = graphAfterNested.cards.find((c) => c.title === 'response')!;
      const nestedExcerptNode = graphAfterNested.nodes.find(
        (n) => n.cardId === nestedExcerptCard.id,
      )!;

      expect(nestedOwnNode.parentNodeId).toBe(ownNode.id);
      expect(nestedExcerptNode.parentNodeId).toBe(ownNode.id);
      expect(
        graphAfterNested.edges.some(
          (e) => e.sourceNodeId === ownNode.id && e.targetNodeId === nestedExcerptNode.id,
        ),
      ).toBe(true);
      const nestedOverlaps =
        nestedOwnNode.posX < nestedExcerptNode.posX + DEFAULT_CARD_SIZE.width &&
        nestedOwnNode.posX + DEFAULT_CARD_SIZE.width > nestedExcerptNode.posX &&
        nestedOwnNode.posY < nestedExcerptNode.posY + DEFAULT_CARD_SIZE.height &&
        nestedOwnNode.posY + DEFAULT_CARD_SIZE.height > nestedExcerptNode.posY;
      expect(nestedOverlaps).toBe(false);
    });

    it('preserves the target captured at invocation time across target switch, target clear, and target deletion while queued (#186)', async () => {
      const backend = createMemoryBackend();
      const store = createStudySyncStore(backend);
      await store.getState().initialize();
      const notebookId = store.getState().notebook!.id;

      const cardA = (await store
        .getState()
        .createOwnCard({ title: 'Card A', position: { x: 40, y: 40 } }))!;
      const cardB = (await store
        .getState()
        .createOwnCard({ title: 'Card B', position: { x: 40, y: 300 } }))!;

      const originalCreateCard = backend.createCard.bind(backend);
      const createCardSpy = vi.spyOn(backend, 'createCard');

      // Case 1: switch target from A to B while second New Card is queued -> second still nests under A.
      store.getState().selectNode(cardA.node.id);
      let releaseSwitch!: () => void;
      createCardSpy.mockImplementationOnce(async (input) => {
        await new Promise<void>((resolve) => {
          releaseSwitch = resolve;
        });
        return originalCreateCard(input);
      });
      const firstSwitchPromise = store.getState().createOwnCard({ title: 'A child 1' });
      await vi.waitFor(() => expect(createCardSpy).toHaveBeenCalledTimes(1));
      const secondSwitchPromise = store.getState().createOwnCard({ title: 'A child 2' });
      store.getState().selectNode(cardB.node.id);
      releaseSwitch();
      const [, secondSwitch] = await Promise.all([firstSwitchPromise, secondSwitchPromise]);

      const graphAfterSwitch = await backend.loadNotebookGraph(notebookId);
      const secondSwitchNode = graphAfterSwitch.nodes.find((n) => n.id === secondSwitch!.node.id)!;
      expect(secondSwitchNode.parentNodeId).toBe(cardA.node.id);
      expect(
        graphAfterSwitch.edges.filter((e) => e.targetNodeId === secondSwitchNode.id),
      ).toMatchObject([{ sourceNodeId: cardA.node.id, targetNodeId: secondSwitchNode.id }]);

      // Case 2: clear target while second New Card is queued -> second still nests under A.
      store.getState().selectNode(cardA.node.id);
      let releaseClear!: () => void;
      createCardSpy.mockImplementationOnce(async (input) => {
        await new Promise<void>((resolve) => {
          releaseClear = resolve;
        });
        return originalCreateCard(input);
      });
      const firstClearPromise = store.getState().createOwnCard({ title: 'A child 3' });
      await vi.waitFor(() => expect(createCardSpy).toHaveBeenCalledTimes(3));
      const secondClearPromise = store.getState().createOwnCard({ title: 'A child 4' });
      store.getState().selectNode(null);
      releaseClear();
      const [, secondClear] = await Promise.all([firstClearPromise, secondClearPromise]);

      const graphAfterClear = await backend.loadNotebookGraph(notebookId);
      const secondClearNode = graphAfterClear.nodes.find((n) => n.id === secondClear!.node.id)!;
      expect(secondClearNode.parentNodeId).toBe(cardA.node.id);
      expect(
        graphAfterClear.edges.filter((e) => e.targetNodeId === secondClearNode.id),
      ).toMatchObject([{ sourceNodeId: cardA.node.id, targetNodeId: secondClearNode.id }]);

      // Case 3: delete original target A while second New Card is queued, then select B ->
      // second is promoted cleanly to a root card and NEVER attached to B.
      store.getState().selectNode(cardA.node.id);
      let releaseDelete!: () => void;
      createCardSpy.mockImplementationOnce(async (input) => {
        await new Promise<void>((resolve) => {
          releaseDelete = resolve;
        });
        return originalCreateCard(input);
      });
      const firstDeletePromise = store.getState().createOwnCard({ title: 'A child 5' });
      await vi.waitFor(() => expect(createCardSpy).toHaveBeenCalledTimes(5));
      const secondDeletePromise = store.getState().createOwnCard({ title: 'Orphaned queued card' });

      const removePromise = store.getState().removeCard(cardA.card.id);
      store.getState().selectNode(cardB.node.id);
      releaseDelete();
      const [, secondDelete] = await Promise.all([
        firstDeletePromise,
        secondDeletePromise,
        removePromise,
      ]);

      const graphAfterDelete = await backend.loadNotebookGraph(notebookId);
      const orphanedNode = graphAfterDelete.nodes.find((n) => n.id === secondDelete!.node.id)!;
      expect(orphanedNode.parentNodeId).toBeNull();
      expect(graphAfterDelete.edges.filter((e) => e.targetNodeId === orphanedNode.id)).toEqual([]);
      expect(
        graphAfterDelete.edges.some(
          (e) => e.sourceNodeId === cardB.node.id && e.targetNodeId === orphanedNode.id,
        ),
      ).toBe(false);
    });

    it('serializes child creation, parent deletion, delete-failure rollback, and immediate Undo across both createOwnCard and excerptSelection (#186)', async () => {
      const assertMatchesBackend = async (
        store: ReturnType<typeof createStudySyncStore>,
        backend: ReturnType<typeof createMemoryBackend>,
        notebookId: string,
      ) => {
        const state = store.getState();
        const graph = await backend.loadNotebookGraph(notebookId);

        // No duplicate card, node, or edge IDs in store or backend.
        expect(new Set(state.cards.map((c) => c.id)).size).toBe(state.cards.length);
        expect(new Set(state.nodes.map((n) => n.id)).size).toBe(state.nodes.length);
        expect(new Set(state.edges.map((e) => e.id)).size).toBe(state.edges.length);
        expect(new Set(graph.cards.map((c) => c.id)).size).toBe(graph.cards.length);
        expect(new Set(graph.nodes.map((n) => n.id)).size).toBe(graph.nodes.length);
        expect(new Set(graph.edges.map((e) => e.id)).size).toBe(graph.edges.length);

        const sortById = <T extends { id: string }>(items: readonly T[]) =>
          [...items].sort((a, b) => a.id.localeCompare(b.id));

        expect(sortById(state.cards).map((c) => ({ id: c.id, origin: c.origin }))).toEqual(
          sortById(graph.cards).map((c) => ({ id: c.id, origin: c.origin })),
        );
        expect(
          sortById(state.nodes).map((n) => ({
            id: n.id,
            cardId: n.cardId,
            parentNodeId: n.parentNodeId,
          })),
        ).toEqual(
          sortById(graph.nodes).map((n) => ({
            id: n.id,
            cardId: n.cardId,
            parentNodeId: n.parentNodeId,
          })),
        );
        expect(
          sortById(state.edges).map((e) => ({
            id: e.id,
            sourceNodeId: e.sourceNodeId,
            targetNodeId: e.targetNodeId,
          })),
        ).toEqual(
          sortById(graph.edges).map((e) => ({
            id: e.id,
            sourceNodeId: e.sourceNodeId,
            targetNodeId: e.targetNodeId,
          })),
        );
        return graph;
      };

      // 1) Own-card child already committed in backend with response held, then delete parent,
      //    then release response -> child is promoted to root with zero edges in both store & backend;
      //    immediate Undo after delete restores parent + edge identically in both.
      {
        const backend = createMemoryBackend();
        const store = createStudySyncStore(backend);
        await store.getState().initialize();
        const notebookId = store.getState().notebook!.id;

        const parent = (await store.getState().createOwnCard({ title: 'Parent' }))!;
        store.getState().selectNode(parent.node.id);

        const originalCreateCard = backend.createCard.bind(backend);
        const deleteSpy = vi.spyOn(backend, 'deleteCard');
        let markCommitted!: () => void;
        const committed = new Promise<void>((resolve) => {
          markCommitted = resolve;
        });
        let releaseCreateResponse!: () => void;
        vi.spyOn(backend, 'createCard').mockImplementationOnce(async (input) => {
          const created = await originalCreateCard(input);
          markCommitted();
          await new Promise<void>((resolve) => {
            releaseCreateResponse = resolve;
          });
          return created;
        });

        const createPromise = store.getState().createOwnCard({ title: 'Committed child' });
        await committed;
        const removePromise = store.getState().removeCard(parent.card.id);
        await Promise.resolve();
        expect(deleteSpy).not.toHaveBeenCalled();

        releaseCreateResponse();
        const [child] = await Promise.all([createPromise, removePromise]);

        const graphAfterDelete = await assertMatchesBackend(store, backend, notebookId);
        expect(graphAfterDelete.cards.map((c) => c.id)).toEqual([child!.card.id]);
        expect(graphAfterDelete.nodes[0]?.parentNodeId).toBeNull();
        expect(graphAfterDelete.edges).toEqual([]);

        // Now repeat with immediate Undo queued right behind delete while create response is held.
        await store.getState().undoRemoveCard();
        await assertMatchesBackend(store, backend, notebookId);
        expect(store.getState().nodes.find((n) => n.id === child!.node.id)?.parentNodeId).toBe(
          parent.node.id,
        );

        let markCommitted2!: () => void;
        const committed2 = new Promise<void>((resolve) => {
          markCommitted2 = resolve;
        });
        let releaseCreate2!: () => void;
        vi.spyOn(backend, 'createCard').mockImplementationOnce(async (input) => {
          const created = await originalCreateCard(input);
          markCommitted2();
          await new Promise<void>((resolve) => {
            releaseCreate2 = resolve;
          });
          return created;
        });

        store.getState().selectNode(parent.node.id);
        const create2Promise = store.getState().createOwnCard({ title: 'Child before undo' });
        await committed2;
        const remove2Promise = store.getState().removeCard(parent.card.id);
        const undo2Promise = store.getState().undoRemoveCard();
        releaseCreate2();
        const [child2] = await Promise.all([create2Promise, remove2Promise, undo2Promise]);

        const graphAfterUndo = await assertMatchesBackend(store, backend, notebookId);
        expect(graphAfterUndo.nodes.find((n) => n.id === child2!.node.id)?.parentNodeId).toBe(
          parent.node.id,
        );
        expect(
          graphAfterUndo.edges.filter((e) => e.targetNodeId === child2!.node.id),
        ).toMatchObject([{ sourceNodeId: parent.node.id, targetNodeId: child2!.node.id }]);
      }

      // 2) Delete parent fails and rolls back while a queued child waits -> child keeps parent A.
      //    Covers both: (a) second child queued behind first child + paused failing delete,
      //    and (b) delete starting first (paused & failing) with child queued right behind it.
      {
        const backend = createMemoryBackend();
        const store = createStudySyncStore(backend);
        await store.getState().initialize();
        const notebookId = store.getState().notebook!.id;

        const cardA = (await store
          .getState()
          .createOwnCard({ title: 'Parent A', position: { x: 40, y: 40 } }))!;
        const cardB = (await store
          .getState()
          .createOwnCard({ title: 'Parent B', position: { x: 40, y: 300 } }))!;

        // 2a) Child 1 paused, Child 2 queued under A, removeCard(A) queued and fails.
        const originalCreateCard = backend.createCard.bind(backend);
        let releaseChild1!: () => void;
        vi.spyOn(backend, 'createCard').mockImplementationOnce(async (input) => {
          await new Promise<void>((resolve) => {
            releaseChild1 = resolve;
          });
          return originalCreateCard(input);
        });
        let failDelete2a!: (error: Error) => void;
        vi.spyOn(backend, 'deleteCard').mockImplementationOnce(
          () =>
            new Promise((_resolve, reject) => {
              failDelete2a = reject;
            }),
        );

        store.getState().selectNode(cardA.node.id);
        const c1Promise = store.getState().createOwnCard({ title: 'Child 1' });
        await vi.waitFor(() => expect(releaseChild1).toBeDefined());
        const c2Promise = store.getState().createOwnCard({ title: 'Child 2' });
        const del2aPromise = store.getState().removeCard(cardA.card.id);

        releaseChild1();
        await vi.waitFor(() => expect(failDelete2a).toBeDefined());
        failDelete2a(new Error('delete failed'));
        const [c1, c2] = await Promise.all([c1Promise, c2Promise, del2aPromise]);

        const graph2a = await assertMatchesBackend(store, backend, notebookId);
        expect(graph2a.nodes.find((n) => n.id === c1!.node.id)?.parentNodeId).toBe(cardA.node.id);
        expect(graph2a.nodes.find((n) => n.id === c2!.node.id)?.parentNodeId).toBe(cardA.node.id);
        expect(graph2a.edges.filter((e) => e.sourceNodeId === cardA.node.id)).toHaveLength(2);

        // 2b) Delete A starts first (paused & fails), Child 3 queued right behind it ->
        //     Child 3 waits for delete rollback, sees A restored, and nests under A (never B).
        let failDelete2b!: (error: Error) => void;
        vi.spyOn(backend, 'deleteCard').mockImplementationOnce(
          () =>
            new Promise((_resolve, reject) => {
              failDelete2b = reject;
            }),
        );
        store.getState().selectNode(cardA.node.id);
        const del2bPromise = store.getState().removeCard(cardA.card.id);
        const c3Promise = store.getState().createOwnCard({ title: 'Child 3' });
        await vi.waitFor(() => expect(failDelete2b).toBeDefined());
        store.getState().selectNode(cardB.node.id);
        failDelete2b(new Error('disk busy'));
        const [, c3] = await Promise.all([del2bPromise, c3Promise]);

        const graph2b = await assertMatchesBackend(store, backend, notebookId);
        expect(graph2b.nodes.find((n) => n.id === c3!.node.id)?.parentNodeId).toBe(cardA.node.id);
        expect(graph2b.edges.filter((e) => e.targetNodeId === c3!.node.id)).toMatchObject([
          { sourceNodeId: cardA.node.id, targetNodeId: c3!.node.id },
        ]);

        // 2c) Delete A starts first (paused & succeeds), Child 4 queued right behind it while
        //     user selects B -> Child 4 waits for delete success and becomes a root (never B).
        const originalDeleteCard = backend.deleteCard.bind(backend);
        let finishDelete2c!: () => void;
        vi.spyOn(backend, 'deleteCard').mockImplementationOnce(async (id) => {
          await new Promise<void>((resolve) => {
            finishDelete2c = resolve;
          });
          return originalDeleteCard(id);
        });
        store.getState().selectNode(cardA.node.id);
        const del2cPromise = store.getState().removeCard(cardA.card.id);
        const c4Promise = store.getState().createOwnCard({ title: 'Child 4 root fallback' });
        await vi.waitFor(() => expect(finishDelete2c).toBeDefined());
        store.getState().selectNode(cardB.node.id);
        finishDelete2c();
        const [, c4] = await Promise.all([del2cPromise, c4Promise]);

        const graph2c = await assertMatchesBackend(store, backend, notebookId);
        expect(graph2c.nodes.find((n) => n.id === c4!.node.id)?.parentNodeId).toBeNull();
        expect(graph2c.edges.filter((e) => e.targetNodeId === c4!.node.id)).toEqual([]);
      }

      // 3) Cross-regression with `excerptSelection()` sharing the same queue:
      //    in-flight committed excerpt -> delete parent -> immediate Undo, plus delete-failure rollback.
      {
        const backend = createMemoryBackend({
          library: {
            '/books/habits.txt': new TextEncoder().encode(
              'Cue, craving, response, reward, and repetition.',
            ),
          },
        });
        const store = createStudySyncStore(backend);
        await store.getState().initialize();
        await store.getState().openDocument();
        const docId = store.getState().activeDocumentId!;
        const notebookId = store.getState().notebook!.id;

        const parent = (await store.getState().createOwnCard({ title: 'Habit loop' }))!;
        const other = (await store
          .getState()
          .createOwnCard({ title: 'Other topic', position: { x: 40, y: 300 } }))!;

        // 3a) Excerpt committed in backend (response held) -> delete parent -> release ->
        //     excerpt promoted to root, then Undo restores parent + edge cleanly.
        const originalCreateExcerpt = backend.createExcerpt.bind(backend);
        let markExcerptCommitted!: () => void;
        const excerptCommitted = new Promise<void>((resolve) => {
          markExcerptCommitted = resolve;
        });
        let releaseExcerptResponse!: () => void;
        vi.spyOn(backend, 'createExcerpt').mockImplementationOnce(async (input) => {
          const created = await originalCreateExcerpt(input);
          markExcerptCommitted();
          await new Promise<void>((resolve) => {
            releaseExcerptResponse = resolve;
          });
          return created;
        });

        store.getState().selectNode(parent.node.id);
        store.getState().setSelection({
          documentId: docId,
          anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 12, lineIndex: 0 },
          text: 'Cue, craving',
          imagePng: null,
        });
        const excerpt1Promise = store.getState().excerptSelection();
        await excerptCommitted;
        const deleteParentPromise = store.getState().removeCard(parent.card.id);
        releaseExcerptResponse();
        await Promise.all([excerpt1Promise, deleteParentPromise]);

        const graphAfterExcerptDelete = await assertMatchesBackend(store, backend, notebookId);
        const excerpt1Card = graphAfterExcerptDelete.cards.find((c) => c.title === 'Cue, craving')!;
        const excerpt1Node = graphAfterExcerptDelete.nodes.find(
          (n) => n.cardId === excerpt1Card.id,
        )!;
        expect(excerpt1Node.parentNodeId).toBeNull();
        expect(graphAfterExcerptDelete.edges).toEqual([]);

        // Undo restores parent and re-attaches the excerpt edge identically in store & backend.
        await store.getState().undoRemoveCard();
        const graphAfterExcerptUndo = await assertMatchesBackend(store, backend, notebookId);
        expect(
          graphAfterExcerptUndo.nodes.find((n) => n.id === excerpt1Node.id)?.parentNodeId,
        ).toBe(parent.node.id);
        expect(
          graphAfterExcerptUndo.edges.filter((e) => e.targetNodeId === excerpt1Node.id),
        ).toMatchObject([{ sourceNodeId: parent.node.id, targetNodeId: excerpt1Node.id }]);

        // 3b) Delete parent paused & fails while excerptSelection is queued right behind it ->
        //     excerpt waits for rollback and still nests under `parent`, never `other`.
        let failExcerptDelete!: (error: Error) => void;
        vi.spyOn(backend, 'deleteCard').mockImplementationOnce(
          () =>
            new Promise((_resolve, reject) => {
              failExcerptDelete = reject;
            }),
        );
        store.getState().selectNode(parent.node.id);
        store.getState().setSelection({
          documentId: docId,
          anchor: { format: 'txt', startByteOffset: 14, endByteOffset: 22, lineIndex: 0 },
          text: 'response',
          imagePng: null,
        });
        const delFailPromise = store.getState().removeCard(parent.card.id);
        const excerpt2Promise = store.getState().excerptSelection();
        await vi.waitFor(() => expect(failExcerptDelete).toBeDefined());
        store.getState().selectNode(other.node.id);
        failExcerptDelete(new Error('delete aborted'));
        await Promise.all([delFailPromise, excerpt2Promise]);

        const graphAfterExcerptRollback = await assertMatchesBackend(store, backend, notebookId);
        const excerpt2Card = graphAfterExcerptRollback.cards.find((c) => c.title === 'response')!;
        const excerpt2Node = graphAfterExcerptRollback.nodes.find(
          (n) => n.cardId === excerpt2Card.id,
        )!;
        expect(excerpt2Node.parentNodeId).toBe(parent.node.id);
        expect(
          graphAfterExcerptRollback.edges.filter((e) => e.targetNodeId === excerpt2Node.id),
        ).toMatchObject([{ sourceNodeId: parent.node.id, targetNodeId: excerpt2Node.id }]);
      }
    });
  });

  describe('edge deletion and undo (#183)', () => {
    it('deletes and undoes cross-links with exact id and endpoints', async () => {
      const a = (await state().createOwnCard({ title: 'Card A', position: { x: 40, y: 40 } }))!;
      const b = (await state().createOwnCard({ title: 'Card B', position: { x: 360, y: 40 } }))!;
      await state().connectNodes(a.node.id, b.node.id);
      const edge = state().edges[0]!;

      await state().removeEdge(edge.id);
      expect(state().edges).toEqual([]);
      expect(state().deletedEdgeHistory).toHaveLength(1);
      expect(selectLatestUndoableDeletionKind(state())).toBe('edge');

      const restored = await state().undoRemoveEdge();
      expect(restored?.edge).toEqual(edge);
      expect(restored?.reparentedNode).toBeNull();
      expect(state().edges).toEqual([edge]);
      expect(state().deletedEdgeHistory).toEqual([]);
      expect(selectLatestUndoableDeletionKind(state())).toBeNull();
    });

    it('clears parentNodeId when deleting a nesting link and restores both edge and hierarchy on undo', async () => {
      const parent = (await state().createOwnCard({
        title: 'Parent',
        position: { x: 40, y: 40 },
      }))!;
      state().selectNode(parent.node.id);
      const child = (await state().createOwnCard({ title: 'Child' }))!;
      const nestingEdge = child.edge!;
      expect(state().nodes.find((n) => n.id === child.node.id)?.parentNodeId).toBe(parent.node.id);

      await state().removeEdge(nestingEdge.id);
      expect(state().edges).toEqual([]);
      expect(state().nodes.find((n) => n.id === child.node.id)?.parentNodeId).toBeNull();

      const restored = await state().undoRemoveEdge();
      expect(restored?.edge).toEqual(nestingEdge);
      expect(restored?.reparentedNode?.parentNodeId).toBe(parent.node.id);
      expect(state().edges).toEqual([nestingEdge]);
      expect(state().nodes.find((n) => n.id === child.node.id)?.parentNodeId).toBe(parent.node.id);
    });

    it('rolls back failed nesting-link deletion and preserves chronological order on failed restore', async () => {
      const parent = (await state().createOwnCard({
        title: 'Parent',
        position: { x: 40, y: 40 },
      }))!;
      state().selectNode(parent.node.id);
      const child = (await state().createOwnCard({ title: 'Child' }))!;
      const edge = child.edge!;

      // Failed deleteEdge rolls back edge, parentNodeId, and undo history.
      vi.spyOn(backend, 'deleteEdge').mockRejectedValueOnce(new Error('disk error'));
      await state().removeEdge(edge.id);
      expect(state().edges).toEqual([edge]);
      expect(state().nodes.find((n) => n.id === child.node.id)?.parentNodeId).toBe(parent.node.id);
      expect(state().deletedEdgeHistory).toEqual([]);
      expect(state().undoableDeletions).toEqual([]);
      expect(state().error).toBe('disk error');
      state().dismissError();

      const peer = (await state().createOwnCard({ title: 'Peer', position: { x: 40, y: 240 } }))!;

      // Succeed deleteEdge, then queue a newer card deletion while restoreEdge is in flight and fails.
      await state().removeEdge(edge.id);
      const edgeOpId = state().undoableDeletions[0]!.opId;

      let rejectRestore!: (err: Error) => void;
      vi.spyOn(backend, 'restoreEdge').mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectRestore = reject;
          }),
      );
      const undoPromise = state().undoRemoveEdge(edgeOpId);
      await vi.waitFor(() => expect(rejectRestore).toBeDefined());
      const removePeerPromise = state().removeCard(peer.card.id);
      rejectRestore(new Error('restore blocked'));
      await Promise.all([undoPromise, removePeerPromise]);

      expect(state().error).toBe('restore blocked');
      expect(selectLatestUndoableDeletionKind(state())).toBe('card');
      expect(state().undoableDeletions.map((u) => u.kind)).toEqual(['edge', 'card']);

      await state().undoRemoveCard();
      expect(selectLatestUndoableDeletionKind(state())).toBe('edge');
      await state().undoRemoveEdge();
      expect(state().edges).toEqual([edge]);
      expect(state().nodes.find((n) => n.id === child.node.id)?.parentNodeId).toBe(parent.node.id);
    });

    it('serializes queued removeEdge followed immediately by undoRemoveEdge on cardGraphQueue', async () => {
      const a = (await state().createOwnCard({ title: 'A', position: { x: 40, y: 40 } }))!;
      const b = (await state().createOwnCard({ title: 'B', position: { x: 360, y: 40 } }))!;
      await state().connectNodes(a.node.id, b.node.id);
      const edge = state().edges[0]!;

      const originalDeleteEdge = backend.deleteEdge.bind(backend);
      let releaseDelete!: () => void;
      vi.spyOn(backend, 'deleteEdge').mockImplementationOnce(async (id) => {
        await new Promise<void>((resolve) => {
          releaseDelete = resolve;
        });
        return originalDeleteEdge(id);
      });

      const deletePromise = state().removeEdge(edge.id);
      await vi.waitFor(() => expect(releaseDelete).toBeDefined());
      expect(selectLatestUndoableDeletionKind(state())).toBe('edge');

      const undoPromise = state().undoRemoveEdge();
      expect(selectLatestUndoableDeletionKind(state())).toBeNull();

      releaseDelete();
      await Promise.all([deletePromise, undoPromise]);

      const graph = await backend.loadNotebookGraph(state().notebook!.id);
      expect(graph.edges).toEqual([edge]);
      expect(state().edges).toEqual([edge]);
    });

    it('reuses a re-linked same-direction edge on Undo for both nesting and cross-links without blocking older deletions', async () => {
      // 1. Nesting edge: older deleted card stays reachable after delete -> re-link -> Undo.
      const earlierCard = (await state().createOwnCard({
        title: 'Earlier card',
        position: { x: 40, y: 300 },
      }))!;
      await state().removeCard(earlierCard.card.id);
      expect(selectLatestUndoableDeletionKind(state())).toBe('card');

      const parent = (await state().createOwnCard({
        title: 'Parent A',
        position: { x: 40, y: 40 },
      }))!;
      state().selectNode(parent.node.id);
      const child = (await state().createOwnCard({ title: 'Child B' }))!;
      const oldNestingEdge = child.edge!;

      await state().removeEdge(oldNestingEdge.id);
      expect(state().nodes.find((n) => n.id === child.node.id)?.parentNodeId).toBeNull();

      // Re-link A -> B via quick link (creates a cross-link with a new id while B has no parent).
      await state().connectNodes(parent.node.id, child.node.id);
      const replacementNesting = state().edges.find(
        (e) => e.sourceNodeId === parent.node.id && e.targetNodeId === child.node.id,
      )!;
      expect(replacementNesting.id).not.toBe(oldNestingEdge.id);
      expect(state().nodes.find((n) => n.id === child.node.id)?.parentNodeId).toBeNull();

      // First Undo reuses replacement edge, restores B's parentNodeId, and consumes the old snapshot.
      const restoredNesting = await state().undoRemoveEdge();
      expect(state().error).toBeNull();
      expect(restoredNesting?.edge).toEqual(replacementNesting);
      expect(restoredNesting?.reparentedNode?.parentNodeId).toBe(parent.node.id);
      expect(
        state().edges.filter(
          (e) => e.sourceNodeId === parent.node.id && e.targetNodeId === child.node.id,
        ),
      ).toEqual([replacementNesting]);
      expect(state().nodes.find((n) => n.id === child.node.id)?.parentNodeId).toBe(parent.node.id);

      const graphAfterNestingUndo = await backend.loadNotebookGraph(state().notebook!.id);
      expect(
        graphAfterNestingUndo.edges.filter(
          (e) => e.sourceNodeId === parent.node.id && e.targetNodeId === child.node.id,
        ),
      ).toEqual([replacementNesting]);
      expect(graphAfterNestingUndo.nodes.find((n) => n.id === child.node.id)?.parentNodeId).toBe(
        parent.node.id,
      );

      // Next Undo reaches the earlier deleted card cleanly (stack is not deadlocked).
      expect(selectLatestUndoableDeletionKind(state())).toBe('card');
      await state().undoRemoveCard();
      expect(state().cards.some((c) => c.id === earlierCard.card.id)).toBe(true);
      expect(selectLatestUndoableDeletionKind(state())).toBeNull();

      // 2. Cross-link: older deleted highlight stays reachable after delete -> re-link -> Undo.
      const docId = await openDocument();
      state().setSelection({
        documentId: docId,
        anchor: pdfAnchor as ReaderSelection['anchor'],
        text: 'highlighted quote',
        imagePng: null,
      });
      const highlight = (await state().createAnnotationFromSelection({ color: '#fde047' }))!;
      await state().removeAnnotation(highlight.id);
      expect(selectLatestUndoableDeletionKind(state())).toBe('annotation');

      const peer = (await state().createOwnCard({
        title: 'Peer C',
        position: { x: 400, y: 220 },
      }))!;
      await state().connectNodes(child.node.id, peer.node.id);
      const oldCrossEdge = state().edges.find(
        (e) => e.sourceNodeId === child.node.id && e.targetNodeId === peer.node.id,
      )!;
      await state().removeEdge(oldCrossEdge.id);
      await state().connectNodes(child.node.id, peer.node.id);
      const replacementCross = state().edges.find(
        (e) => e.sourceNodeId === child.node.id && e.targetNodeId === peer.node.id,
      )!;
      expect(replacementCross.id).not.toBe(oldCrossEdge.id);

      const restoredCross = await state().undoRemoveEdge();
      expect(state().error).toBeNull();
      expect(restoredCross?.edge).toEqual(replacementCross);
      expect(restoredCross?.reparentedNode).toBeNull();
      expect(
        state().edges.filter(
          (e) => e.sourceNodeId === child.node.id && e.targetNodeId === peer.node.id,
        ),
      ).toEqual([replacementCross]);
      expect(state().nodes.find((n) => n.id === peer.node.id)?.parentNodeId).toBeNull();

      const graphAfterCrossUndo = await backend.loadNotebookGraph(state().notebook!.id);
      expect(
        graphAfterCrossUndo.edges.filter(
          (e) => e.sourceNodeId === child.node.id && e.targetNodeId === peer.node.id,
        ),
      ).toEqual([replacementCross]);
      expect(graphAfterCrossUndo.nodes.find((n) => n.id === peer.node.id)?.parentNodeId).toBeNull();

      // Next Undo reaches the earlier deleted highlight cleanly.
      expect(selectLatestUndoableDeletionKind(state())).toBe('annotation');
      await state().undoRemoveAnnotation();
      expect(state().annotations.some((a) => a.id === highlight.id)).toBe(true);
      expect(selectLatestUndoableDeletionKind(state())).toBeNull();
    });

    it('scopes highlight undo selectors and document-targeted restores to the owning document (#253)', async () => {
      const multiBackend = createMemoryBackend({
        library: {
          '/books/a.txt': new TextEncoder().encode('Alpha text\n'),
          '/books/b.txt': new TextEncoder().encode('Beta text\n'),
        },
      });
      const multiStore = createStudySyncStore(multiBackend);
      await multiStore.getState().initialize();

      await multiStore.getState().openDocument();
      const docA = multiStore.getState().activeDocumentId!;
      await multiStore.getState().openDocument();
      const docB = multiStore.getState().activeDocumentId!;

      // Delete a highlight in Doc A while Doc A is active.
      multiStore.getState().activateDocument(docA);
      multiStore.getState().setSelection({
        documentId: docA,
        anchor: txtAnchor,
        text: 'Alph',
        imagePng: null,
      });
      const annA = (await multiStore.getState().createAnnotationFromSelection())!;
      await multiStore.getState().removeAnnotation(annA.id);

      expect(selectLatestUndoableDeletionKind(multiStore.getState())).toBe('annotation');
      expect(selectHasUndoableAnnotationDeletion(multiStore.getState(), docA)).toBe(true);
      expect(selectHasUndoableAnnotationDeletion(multiStore.getState(), docB)).toBe(false);

      // Switch to Doc B: global Undo sees nothing, and Doc B cannot restore Doc A's highlight.
      multiStore.getState().activateDocument(docB);
      expect(selectLatestUndoableDeletion(multiStore.getState())).toBeNull();
      expect(selectLatestUndoableDeletionKind(multiStore.getState())).toBeNull();
      expect(selectLatestUndoableAnnotationDeletion(multiStore.getState())).toBeNull();
      expect(await multiStore.getState().undoRemoveAnnotation(undefined, docB)).toBeNull();
      expect(multiStore.getState().annotations).toHaveLength(0);

      // Closing all tabs (activeDocumentId === null) also hides document-scoped highlight Undo.
      multiStore.getState().closeDocument(docA);
      multiStore.getState().closeDocument(docB);
      expect(multiStore.getState().activeDocumentId).toBeNull();
      expect(selectLatestUndoableDeletion(multiStore.getState())).toBeNull();

      // Reopening Doc A makes its highlight undoable again.
      multiStore.getState().activateDocument(docA);
      const latestA = selectLatestUndoableDeletion(multiStore.getState());
      expect(latestA).toMatchObject({ kind: 'annotation', targetId: annA.id, documentId: docA });
      const restored = await multiStore
        .getState()
        .undoRemoveAnnotation(latestA?.opId, latestA?.documentId);
      expect(restored?.id).toBe(annA.id);
      expect(multiStore.getState().annotations.map((a) => a.id)).toEqual([annA.id]);
    });

    it('preserves concurrent child position and collapsed state when nesting link restore response arrives late', async () => {
      const parent = (await state().createOwnCard({
        title: 'Parent',
        position: { x: 40, y: 40 },
      }))!;
      state().selectNode(parent.node.id);
      const child = (await state().createOwnCard({ title: 'Child' }))!;
      const nestingEdge = child.edge!;
      const notebookId = state().notebook!.id;

      await state().removeEdge(nestingEdge.id);
      expect(state().nodes.find((n) => n.id === child.node.id)?.parentNodeId).toBeNull();

      const origRestoreEdge = backend.restoreEdge.bind(backend);
      let restoreCommitted!: () => void;
      const waitRestoreCommitted = new Promise<void>((resolve) => {
        restoreCommitted = resolve;
      });
      let releaseRestoreResponse!: () => void;
      const restoreResponseGate = new Promise<void>((resolve) => {
        releaseRestoreResponse = resolve;
      });

      vi.spyOn(backend, 'restoreEdge').mockImplementationOnce(async (id) => {
        const result = await origRestoreEdge(id);
        restoreCommitted();
        await restoreResponseGate;
        return result;
      });

      // 1. Restore commits on the backend while its response is still in flight.
      const undoPromise = state().undoRemoveEdge();
      await waitRestoreCommitted;

      // 2. Move and collapse the child node and persist its new layout while restore response is held.
      store.setState((current) => ({
        nodes: current.nodes.map((node) =>
          node.id === child.node.id ? { ...node, isCollapsed: true } : node,
        ),
      }));
      state().dragNode(child.node.id, 620, 280);
      await state().commitNodeLayout(child.node.id);

      // 3. Release the stale restoreEdge response.
      releaseRestoreResponse();
      await undoPromise;

      // Live canvas state keeps the new coordinates and collapsed flag while restoring parentNodeId.
      const liveChild = state().nodes.find((n) => n.id === child.node.id)!;
      expect(liveChild.posX).toBe(620);
      expect(liveChild.posY).toBe(280);
      expect(liveChild.isCollapsed).toBe(true);
      expect(liveChild.parentNodeId).toBe(parent.node.id);

      // Backend state agrees.
      const persisted = await backend.loadNotebookGraph(notebookId);
      const persistedChild = persisted.nodes.find((n) => n.id === child.node.id)!;
      expect(persistedChild.posX).toBe(620);
      expect(persistedChild.posY).toBe(280);
      expect(persistedChild.isCollapsed).toBe(true);
      expect(persistedChild.parentNodeId).toBe(parent.node.id);

      // Reloaded workspace agrees.
      const reopened = createStudySyncStore(backend);
      await reopened.getState().initialize();
      const reloadedChild = reopened.getState().nodes.find((n) => n.id === child.node.id)!;
      expect(reloadedChild.posX).toBe(620);
      expect(reloadedChild.posY).toBe(280);
      expect(reloadedChild.isCollapsed).toBe(true);
      expect(reloadedChild.parentNodeId).toBe(parent.node.id);
    });
  });

  describe('contentChanged relink verification and re-anchoring (#181)', () => {
    it('tracks needs-review status on contentChanged relinks, keeps identical relinks untouched, re-anchors, and restores on relink back', async () => {
      const originalBytes = new TextEncoder().encode(
        'Header line\nThe quick brown fox jumps.\nPack my box.\n',
      );
      const changedBytes = new TextEncoder().encode(
        'Header line\nInserted preface line.\nThe quick brown fox jumps.\nPack my box.\n',
      );
      let currentBytes = originalBytes;
      const library: Record<string, MemoryFile> = {
        '/books/notes.txt': async () => currentBytes,
        '/books/notes-renamed.txt': async () => originalBytes,
      };
      const backend = createMemoryBackend({ library });
      const customStore = createStudySyncStore(backend);
      const state = customStore.getState;
      await state().initialize();
      await state().openDocument();
      const docId = state().activeDocumentId!;
      const originalHash = state().documents.find((d) => d.id === docId)!.fileHash;

      // Create an independent highlight, a MindMap card excerpt, and a bookmark on the original file.
      state().setSelection({
        documentId: docId,
        anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 11, lineIndex: 0 },
        text: 'Header line',
        imagePng: null,
        locationLabel: 'Line 1',
        sourceFileHash: originalHash,
      });
      const unchangedAnn = (await state().createAnnotationFromSelection())!;
      state().setSelection({
        documentId: docId,
        anchor: { format: 'txt', startByteOffset: 12, endByteOffset: 38, lineIndex: 1 },
        text: 'The quick brown fox jumps.',
        imagePng: null,
        locationLabel: 'Line 2',
        sourceFileHash: originalHash,
      });
      await state().excerptSelection();
      const cardAnn = state().annotations.find((a) => a.id !== unchangedAnn.id)!;
      const card = state().cards[0]!;
      const bookmark = (await state().addBookmark(
        docId,
        { format: 'txt', startByteOffset: 12, endByteOffset: 38, lineIndex: 1 },
        'Line 2 · The quick brown fox jumps.',
      ))!;

      expect(unchangedAnn.sourceFileHash).toBe(originalHash);
      expect(cardAnn.sourceFileHash).toBe(originalHash);
      expect(bookmark.sourceFileHash).toBe(originalHash);

      // 1. Relink to identical content (renamed file) -> contentChanged is false, nothing needs review.
      const identicalRelink = await state().relinkDocument(docId, false);
      expect(identicalRelink?.contentChanged).toBe(false);
      expect(
        isAnnotationNeedsReview(cardAnn, state().documents, state().anchorVerificationByDocumentId),
      ).toBe(false);
      expect(
        isBookmarkNeedsReview(bookmark, state().documents, state().anchorVerificationByDocumentId),
      ).toBe(false);

      // 2. Mutate file bytes and confirm in place -> contentChanged is true.
      // Relink back to `/books/notes.txt` first (picker cycles) after mutating bytes.
      currentBytes = changedBytes;
      const changedRelink = await state().relinkDocument(docId, false);
      expect(changedRelink?.contentChanged).toBe(true);
      const changedHash = changedRelink!.document.fileHash;
      expect(changedHash).not.toBe(originalHash);

      // Before reader reports verification, cross-hash items default to needing review.
      expect(
        isAnnotationNeedsReview(
          state().annotations.find((a) => a.id === cardAnn.id)!,
          state().documents,
          state().anchorVerificationByDocumentId,
        ),
      ).toBe(true);
      expect(
        isCardNeedsReview(
          card,
          state().annotations,
          state().documents,
          state().anchorVerificationByDocumentId,
        ),
      ).toBe(true);
      expect(
        selectCardsNeedingReviewCount(
          state().cards,
          state().annotations,
          state().documents,
          state().anchorVerificationByDocumentId,
        ),
      ).toBe(1);

      // Stale hash report is ignored.
      state().reportAnchorVerification({
        documentId: docId,
        fileHash: 'wrong-hash',
        mismatchedAnnotationIds: [],
        matchedAnnotationIds: [unchangedAnn.id, cardAnn.id],
        mismatchedBookmarkIds: [],
        matchedBookmarkIds: [bookmark.id],
      });
      expect(state().anchorVerificationByDocumentId[docId]).toBeUndefined();

      // Reader reports unchangedAnn matched while cardAnn and bookmark mismatched.
      state().reportAnchorVerification({
        documentId: docId,
        fileHash: changedHash,
        mismatchedAnnotationIds: [cardAnn.id],
        matchedAnnotationIds: [unchangedAnn.id],
        mismatchedBookmarkIds: [bookmark.id],
        matchedBookmarkIds: [],
      });
      expect(
        isAnnotationNeedsReview(
          state().annotations.find((a) => a.id === unchangedAnn.id)!,
          state().documents,
          state().anchorVerificationByDocumentId,
        ),
      ).toBe(false);
      expect(
        isAnnotationNeedsReview(
          state().annotations.find((a) => a.id === cardAnn.id)!,
          state().documents,
          state().anchorVerificationByDocumentId,
        ),
      ).toBe(true);
      expect(
        isBookmarkNeedsReview(
          state().bookmarks[0]!,
          state().documents,
          state().anchorVerificationByDocumentId,
        ),
      ).toBe(true);

      // 3. Re-anchoring cardAnn updates its anchor, locationLabel, sourceFileHash, and clears needs-review.
      const reanchored = await state().reanchorAnnotation(
        cardAnn.id,
        { format: 'txt', startByteOffset: 35, endByteOffset: 61, lineIndex: 2 },
        'Line 3',
        changedHash,
      );
      expect(reanchored).toBe(true);
      const updatedCardAnn = state().annotations.find((a) => a.id === cardAnn.id)!;
      expect(updatedCardAnn.sourceFileHash).toBe(changedHash);
      expect(updatedCardAnn.locationLabel).toBe('Line 3');
      expect(
        isCardNeedsReview(
          card,
          state().annotations,
          state().documents,
          state().anchorVerificationByDocumentId,
        ),
      ).toBe(false);
      expect(
        selectCardsNeedingReviewCount(
          state().cards,
          state().annotations,
          state().documents,
          state().anchorVerificationByDocumentId,
        ),
      ).toBe(0);

      // 4. Relinking back to original bytes restores untouched bookmark immediately.
      currentBytes = originalBytes;
      const restoredRelink = await state().relinkDocument(docId, true);
      expect(restoredRelink?.contentChanged).toBe(true);
      expect(restoredRelink?.document.fileHash).toBe(originalHash);
      expect(state().anchorVerificationByDocumentId[docId]).toBeUndefined();
      expect(
        isBookmarkNeedsReview(
          state().bookmarks[0]!,
          state().documents,
          state().anchorVerificationByDocumentId,
        ),
      ).toBe(false);
    });

    it('serializes and field-merges note updates and re-anchors in both response orders and across delete+undo (#181)', async () => {
      const originalBytes = new TextEncoder().encode('alpha\nbeta\n');
      const updatedBytes = new TextEncoder().encode('preface\nalpha\nbeta\n');
      let currentBytes = originalBytes;
      const baseBackend = createMemoryBackend({
        library: { '/books/race.txt': async () => currentBytes },
      });

      let holdNextUpdate: (() => void) | null = null;
      let holdNextReanchor: (() => void) | null = null;
      const backend = {
        ...baseBackend,
        async updateAnnotation(
          annotationId: string,
          patch: Parameters<typeof baseBackend.updateAnnotation>[1],
        ) {
          const saved = await baseBackend.updateAnnotation(annotationId, patch);
          if (holdNextUpdate) {
            const release = holdNextUpdate;
            holdNextUpdate = null;
            await new Promise<void>((resolve) => {
              // Store resolver on helper callback so test can release deterministically.
              (release as unknown as { attach: (fn: () => void) => void }).attach(resolve);
            });
          }
          return saved;
        },
        async reanchorAnnotation(input: Parameters<typeof baseBackend.reanchorAnnotation>[0]) {
          const saved = await baseBackend.reanchorAnnotation(input);
          if (holdNextReanchor) {
            const release = holdNextReanchor;
            holdNextReanchor = null;
            await new Promise<void>((resolve) => {
              (release as unknown as { attach: (fn: () => void) => void }).attach(resolve);
            });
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
        const gate = Object.assign(() => undefined, {
          attach(fn: () => void) {
            releaseFn = fn;
            enteredResolve();
          },
        });
        return {
          gate,
          entered,
          release() {
            releaseFn?.();
          },
        };
      };

      const store = createStudySyncStore(backend);
      const state = () => store.getState();
      await state().initialize();
      await state().openDocument();
      const docId = state().activeDocumentId as string;
      const notebookId = state().notebook!.id;
      const oldHash = state().documents[0]!.fileHash;

      state().setSelection({
        documentId: docId,
        anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 5, lineIndex: 0 },
        text: 'alpha',
        imagePng: null,
        locationLabel: 'Line 1',
        sourceFileHash: oldHash,
      });
      const ann1 = (await state().createAnnotationFromSelection())!;

      state().setSelection({
        documentId: docId,
        anchor: { format: 'txt', startByteOffset: 6, endByteOffset: 10, lineIndex: 1 },
        text: 'beta',
        imagePng: null,
        locationLabel: 'Line 2',
        sourceFileHash: oldHash,
      });
      const ann2 = (await state().createAnnotationFromSelection())!;

      state().setSelection({
        documentId: docId,
        anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 5, lineIndex: 0 },
        text: 'alpha',
        imagePng: null,
        locationLabel: 'Line 1',
        sourceFileHash: oldHash,
      });
      const ann3 = (await state().createAnnotationFromSelection())!;

      // Relink to updated bytes.
      currentBytes = updatedBytes;
      const relinked = await state().relinkDocument(docId, true);
      const newHash = relinked!.document.fileHash;

      // Order 1: delayed note/color save followed by re-anchor on ann1.
      const shiftedAnchor1 = {
        format: 'txt' as const,
        startByteOffset: 8,
        endByteOffset: 13,
        lineIndex: 1,
      };
      const updateGate = makeGate();
      holdNextUpdate = updateGate.gate;
      const pUpdate1 = state().updateAnnotation(ann1.id, { note: 'Saved first', color: '#86efac' });
      await updateGate.entered;
      const pReanchor1 = state().reanchorAnnotation(ann1.id, shiftedAnchor1, 'Line 2', newHash);
      updateGate.release();
      expect(await pUpdate1).toBe(true);
      expect(await pReanchor1).toBe(true);

      const live1 = state().annotations.find((a) => a.id === ann1.id)!;
      expect(live1.note).toBe('Saved first');
      expect(live1.color).toBe('#86efac');
      expect(live1.anchor).toEqual(shiftedAnchor1);
      expect(live1.locationLabel).toBe('Line 2');
      expect(live1.sourceFileHash).toBe(newHash);

      // Order 2: delayed re-anchor followed by note/color save on ann2.
      const shiftedAnchor2 = {
        format: 'txt' as const,
        startByteOffset: 14,
        endByteOffset: 18,
        lineIndex: 2,
      };
      const reanchorGate = makeGate();
      holdNextReanchor = reanchorGate.gate;
      const pReanchor2 = state().reanchorAnnotation(ann2.id, shiftedAnchor2, 'Line 3', newHash);
      await reanchorGate.entered;
      const pUpdate2 = state().updateAnnotation(ann2.id, {
        note: 'Saved second',
        color: '#93c5fd',
      });
      reanchorGate.release();
      expect(await pReanchor2).toBe(true);
      expect(await pUpdate2).toBe(true);

      const live2 = state().annotations.find((a) => a.id === ann2.id)!;
      expect(live2.note).toBe('Saved second');
      expect(live2.color).toBe('#93c5fd');
      expect(live2.anchor).toEqual(shiftedAnchor2);
      expect(live2.locationLabel).toBe('Line 3');
      expect(live2.sourceFileHash).toBe(newHash);

      // Order 3: delete + undo while re-anchor is in flight on ann3.
      const deleteGate = makeGate();
      holdNextReanchor = deleteGate.gate;
      const pReanchor3 = state().reanchorAnnotation(ann3.id, shiftedAnchor1, 'Line 2', newHash);
      await deleteGate.entered;
      const pDelete3 = state().removeAnnotation(ann3.id);
      deleteGate.release();
      expect(await pReanchor3).toBe(true);
      await pDelete3;
      const restored3 = await state().undoRemoveAnnotation();
      expect(restored3?.id).toBe(ann3.id);
      expect(restored3?.anchor).toEqual(shiftedAnchor1);
      expect(restored3?.locationLabel).toBe('Line 2');
      expect(restored3?.sourceFileHash).toBe(newHash);

      // Backend graph and a fresh reopened store agree 100% with live UI state.
      const backendGraph = await baseBackend.loadNotebookGraph(notebookId);
      const reopened = createStudySyncStore(baseBackend);
      await reopened.getState().initialize();
      for (const expected of [live1, live2, restored3!]) {
        const fromBackend = backendGraph.annotations.find((a) => a.id === expected.id)!;
        const fromReopen = reopened.getState().annotations.find((a) => a.id === expected.id)!;
        expect(fromBackend).toMatchObject({
          anchor: expected.anchor,
          note: expected.note,
          color: expected.color,
          locationLabel: expected.locationLabel,
          sourceFileHash: expected.sourceFileHash,
        });
        expect(fromReopen).toEqual(fromBackend);
      }
    });

    it('rejects stale cross-version bookmark writes whose expectedFileHash precedes a content-changing relink (#181)', async () => {
      const bytesA = new TextEncoder().encode('alpha line\n');
      const bytesB = new TextEncoder().encode('beta line\n');
      let currentBytes = bytesA;
      const backend = createMemoryBackend({
        library: { '/books/bm-stale-hash.txt': async () => currentBytes },
      });
      const store = createStudySyncStore(backend);
      const state = () => store.getState();
      await state().initialize();
      await state().openDocument();
      const docId = state().activeDocumentId as string;
      const hashA = state().documents[0]!.fileHash;

      // Relink the document to B before the reader's stale bookmark request from A arrives.
      currentBytes = bytesB;
      const relinked = await state().relinkDocument(docId, true);
      expect(relinked?.contentChanged).toBe(true);
      const hashB = relinked!.document.fileHash;
      expect(hashB).not.toBe(hashA);

      // Late bookmark write carrying A's coordinates and hashA must be rejected, NEVER
      // stamped with hashB!
      const rejected = await state().addBookmark(
        docId,
        { format: 'txt', startByteOffset: 0, endByteOffset: 10, lineIndex: 0 },
        'Line 1 · alpha line',
        hashA,
      );
      expect(rejected).toBeNull();
      expect(state().error).toMatch(/changed/i);
      expect(state().bookmarks).toHaveLength(0);
      expect(await backend.listBookmarks()).toHaveLength(0);

      // A bookmark created against the current file hash B succeeds cleanly.
      state().dismissError();
      const accepted = await state().addBookmark(
        docId,
        { format: 'txt', startByteOffset: 0, endByteOffset: 9, lineIndex: 0 },
        'Line 1 · beta line',
        hashB,
      );
      expect(accepted?.sourceFileHash).toBe(hashB);
      expect(state().bookmarks).toHaveLength(1);
    });

    it('serializes same-location bookmark create, delete, and restore across before-commit and after-commit pauses (#181)', async () => {
      type PauseMode = 'before-commit' | 'after-commit';
      type OpKind = 'create' | 'delete' | 'restore';

      const createControlledSetup = async (fileName: string) => {
        const base = createMemoryBackend({
          library: {
            [`/books/${fileName}`]: new TextEncoder().encode('alpha line\nbeta line\n'),
          },
        });
        const events: string[] = [];
        let pauseConfig: {
          op: OpKind;
          mode: PauseMode;
          entered: () => void;
          release: Promise<void>;
        } | null = null;

        const armPause = (op: OpKind, mode: PauseMode) => {
          let enteredResolve!: () => void;
          let releaseResolve!: () => void;
          const entered = new Promise<void>((resolve) => {
            enteredResolve = resolve;
          });
          const release = new Promise<void>((resolve) => {
            releaseResolve = resolve;
          });
          pauseConfig = { op, mode, entered: enteredResolve, release };
          return { entered, release: releaseResolve };
        };

        const runWithPause = async <T>(
          op: OpKind,
          tag: string,
          work: () => Promise<T>,
        ): Promise<T> => {
          events.push(`${op}:start:${tag}`);
          const active = pauseConfig?.op === op ? pauseConfig : null;
          if (active) pauseConfig = null;
          if (active?.mode === 'before-commit') {
            active.entered();
            await active.release;
          }
          const result = await work();
          if (active?.mode === 'after-commit') {
            active.entered();
            await active.release;
          }
          events.push(`${op}:end:${tag}`);
          return result;
        };

        const backend = {
          ...base,
          createBookmark: (input: Parameters<typeof base.createBookmark>[0]) =>
            runWithPause('create', input.label ?? '', () => base.createBookmark(input)),
          deleteBookmark: (bookmarkId: string) =>
            runWithPause('delete', bookmarkId, () => base.deleteBookmark(bookmarkId)),
          restoreBookmark: (bookmarkId: string) =>
            runWithPause('restore', bookmarkId, () => base.restoreBookmark(bookmarkId)),
        };

        const store = createStudySyncStore(backend);
        await store.getState().initialize();
        await store.getState().openDocument();
        const docId = store.getState().activeDocumentId as string;
        const fileHash = store.getState().documents[0]!.fileHash;

        const assertConsistent = async (
          expected: readonly { id?: string; label: string; anchor: Bookmark['anchor'] }[],
        ) => {
          const live = store.getState().bookmarks;
          const fromBackend = await base.listBookmarks();
          const reopened = createStudySyncStore(base);
          await reopened.getState().initialize();
          const fromReopen = reopened.getState().bookmarks;

          for (const list of [live, fromBackend, fromReopen]) {
            expect(list).toHaveLength(expected.length);
            expected.forEach((want, index) => {
              const got = list[index]!;
              if (want.id !== undefined) expect(got.id).toBe(want.id);
              expect(got.label).toBe(want.label);
              expect(got.anchor).toEqual(want.anchor);
            });
          }
          expect(live).toEqual(fromBackend);
          expect(fromReopen).toEqual(fromBackend);
        };

        return { store, base, docId, fileHash, events, armPause, assertConsistent };
      };

      const anchorA = {
        format: 'txt' as const,
        startByteOffset: 0,
        endByteOffset: 10,
        lineIndex: 0,
      };
      // Same locationKey (lineIndex: 0, startByteOffset: 0), updated endByteOffset:
      const anchorB = {
        format: 'txt' as const,
        startByteOffset: 0,
        endByteOffset: 5,
        lineIndex: 0,
      };

      for (const mode of ['before-commit', 'after-commit'] as const) {
        // 1. Two overlapping creates at the same location: 2nd waits for 1st so final label &
        //    anchor match across live list, backend, and reopened store.
        {
          const { store, docId, fileHash, events, armPause, assertConsistent } =
            await createControlledSetup(`two-creates-${mode}.txt`);
          const pause = armPause('create', mode);
          const firstPromise = store
            .getState()
            .addBookmark(docId, anchorA, 'First Label', fileHash);
          await pause.entered;
          const secondPromise = store
            .getState()
            .addBookmark(docId, anchorB, 'Second Label', fileHash);
          await Promise.resolve();
          await Promise.resolve();
          expect(events).toEqual(['create:start:First Label']);

          pause.release();
          const [first, second] = await Promise.all([firstPromise, secondPromise]);
          expect(first?.id).toBeTruthy();
          expect(second?.id).toBe(first?.id);
          expect(events).toEqual([
            'create:start:First Label',
            'create:end:First Label',
            'create:start:Second Label',
            'create:end:Second Label',
          ]);
          await assertConsistent([{ id: first!.id, label: 'Second Label', anchor: anchorB }]);
        }

        // 2. Create (updating an existing bookmark) followed by delete while create is paused:
        //    delete runs strictly after create, leaving live list, backend, and reopen empty.
        {
          const { store, docId, fileHash, events, armPause, assertConsistent } =
            await createControlledSetup(`create-then-delete-${mode}.txt`);
          const existing = (await store
            .getState()
            .addBookmark(docId, anchorA, 'Initial Label', fileHash))!;
          events.length = 0;

          const pause = armPause('create', mode);
          const updatePromise = store
            .getState()
            .addBookmark(docId, anchorB, 'Late Create Label', fileHash);
          await pause.entered;

          const deletePromise = store.getState().removeBookmark(existing.id);
          expect(store.getState().bookmarks).toHaveLength(0);
          await Promise.resolve();
          await Promise.resolve();
          expect(events).toEqual(['create:start:Late Create Label']);

          pause.release();
          await Promise.all([updatePromise, deletePromise]);
          expect(events).toEqual([
            'create:start:Late Create Label',
            'create:end:Late Create Label',
            `delete:start:${existing.id}`,
            `delete:end:${existing.id}`,
          ]);
          await assertConsistent([]);
        }

        // 3. Delete followed by same-location recreate while delete is paused:
        //    recreate waits for delete and creates a new record preserved everywhere.
        {
          const { store, docId, fileHash, events, armPause, assertConsistent } =
            await createControlledSetup(`delete-then-create-${mode}.txt`);
          const original = (await store
            .getState()
            .addBookmark(docId, anchorA, 'First Label', fileHash))!;
          events.length = 0;

          const pause = armPause('delete', mode);
          const removePromise = store.getState().removeBookmark(original.id);
          await pause.entered;
          const createPromise = store
            .getState()
            .addBookmark(docId, anchorB, 'Replacement Label', fileHash);
          await Promise.resolve();
          await Promise.resolve();
          expect(events).toEqual([`delete:start:${original.id}`]);

          pause.release();
          await removePromise;
          const replacement = (await createPromise)!;
          expect(replacement.id).not.toBe(original.id);
          expect(events).toEqual([
            `delete:start:${original.id}`,
            `delete:end:${original.id}`,
            'create:start:Replacement Label',
            'create:end:Replacement Label',
          ]);
          await assertConsistent([
            { id: replacement.id, label: 'Replacement Label', anchor: anchorB },
          ]);
        }

        // 4a. Restore paused followed by same-location create:
        //     create waits for restore and updates the restored record to the newer label & anchor.
        {
          const { store, docId, fileHash, events, armPause, assertConsistent } =
            await createControlledSetup(`restore-then-create-${mode}.txt`);
          const original = (await store
            .getState()
            .addBookmark(docId, anchorA, 'Old Label', fileHash))!;
          await store.getState().removeBookmark(original.id);
          events.length = 0;

          const pause = armPause('restore', mode);
          const restorePromise = store.getState().restoreBookmark(original.id);
          await pause.entered;
          const createPromise = store.getState().addBookmark(docId, anchorB, 'New Label', fileHash);
          await Promise.resolve();
          await Promise.resolve();
          expect(events).toEqual([`restore:start:${original.id}`]);

          pause.release();
          await restorePromise;
          const updated = (await createPromise)!;
          expect(updated.id).toBe(original.id);
          expect(events).toEqual([
            `restore:start:${original.id}`,
            `restore:end:${original.id}`,
            'create:start:New Label',
            'create:end:New Label',
          ]);
          await assertConsistent([{ id: original.id, label: 'New Label', anchor: anchorB }]);
        }

        // 4b. Create paused followed by restore of a previously deleted bookmark at the same location:
        //     restore runs after create, hits conflict, and preserves the newly created bookmark.
        {
          const { store, docId, fileHash, events, armPause, assertConsistent } =
            await createControlledSetup(`create-then-restore-conflict-${mode}.txt`);
          const original = (await store
            .getState()
            .addBookmark(docId, anchorA, 'Old Label', fileHash))!;
          await store.getState().removeBookmark(original.id);
          events.length = 0;

          const pause = armPause('create', mode);
          const createPromise = store
            .getState()
            .addBookmark(docId, anchorB, 'Fresh Label', fileHash);
          await pause.entered;
          const restorePromise = store.getState().restoreBookmark(original.id);
          await Promise.resolve();
          await Promise.resolve();
          expect(events).toEqual(['create:start:Fresh Label']);

          pause.release();
          const created = (await createPromise)!;
          const restored = await restorePromise;
          expect(created.id).not.toBe(original.id);
          expect(restored).toBeNull();
          expect(store.getState().error).toMatch(/already exists/i);
          await assertConsistent([{ id: created.id, label: 'Fresh Label', anchor: anchorB }]);
        }
      }
    });
  });

  describe('reopening edited files and empty-duplicate relink recovery (#214)', () => {
    it('reopens an edited-in-place file directly on the changed recovery state via Open and drop, and drops removed empty duplicates on relink', async () => {
      let notesBytes = new TextEncoder().encode('original notes line');
      let stagedBytes = new TextEncoder().encode('version three');
      const customBackend = createMemoryBackend({
        library: {
          '/docs/notes.md': async () => notesBytes,
          '/docs/staged.md': async () => stagedBytes,
        },
      });
      const customStore = createStudySyncStore(customBackend);
      await customStore.getState().initialize();

      // Open `/docs/notes.md` and `/docs/staged.md`.
      await customStore.getState().openDocument();
      const notesId = customStore.getState().activeDocumentId as string;
      const originalHash = customStore.getState().documents.find((d) => d.id === notesId)!.fileHash;
      await customStore.getState().openDocument();
      const stagedDupId = customStore.getState().activeDocumentId as string;

      // Add a highlight on notes so it has user records.
      customStore.getState().setSelection({
        documentId: notesId,
        anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 8, lineIndex: 0 },
        text: 'original',
        imagePng: null,
        sourceFileHash: originalHash,
      });
      await customStore.getState().createAnnotationFromSelection();
      expect(customStore.getState().annotations).toHaveLength(1);

      // Edit `/docs/notes.md` in place and reopen it via Open (picker wraps back to notes.md).
      notesBytes = new TextEncoder().encode('edited notes line v2');
      await customStore.getState().openDocument();

      expect(customStore.getState().documents).toHaveLength(2);
      expect(customStore.getState().activeDocumentId).toBe(notesId);
      expect(customStore.getState().documentSourceStatuses[notesId]?.state).toBe('changed');
      expect(customStore.getState().documents.find((d) => d.id === notesId)?.fileHash).toBe(
        originalHash,
      );

      // Dropping an edited copy of an already-dropped file also opens directly on `changed`.
      const fileV1 = new File(['drop alpha'], 'dropped-notes.md', { type: 'text/markdown' });
      await customStore.getState().dropFiles([fileV1]);
      const droppedId = customStore.getState().activeDocumentId as string;
      const fileV2 = new File(['drop beta edited'], 'dropped-notes.md', {
        type: 'text/markdown',
      });
      await customStore.getState().dropFiles([fileV2]);
      expect(customStore.getState().activeDocumentId).toBe(droppedId);
      expect(customStore.getState().documentSourceStatuses[droppedId]?.state).toBe('changed');
      expect(customStore.getState().documents).toHaveLength(3);

      // Move `stagedDup` onto `/docs/notes.md` (same path + empty) to simulate a legacy duplicate,
      // then relink `notesId` in place: removes `stagedDupId` from the store & open tabs.
      notesBytes = new TextEncoder().encode('version three');
      stagedBytes = new TextEncoder().encode('version three');
      await customStore.getState().openDocument(); // staged.md (advances picker)
      await customStore.getState().openDocument(); // notes.md -> associates stagedDupId with /docs/notes.md
      expect(customStore.getState().documents.find((d) => d.id === stagedDupId)?.filePath).toBe(
        '/docs/notes.md',
      );

      const relinked = await customStore.getState().relinkDocument(notesId, true);
      expect(relinked?.removedDocumentId).toBe(stagedDupId);
      expect(customStore.getState().documents.some((d) => d.id === stagedDupId)).toBe(false);
      expect(customStore.getState().openDocumentIds).not.toContain(stagedDupId);
      expect(customStore.getState().documentSourceStatuses[notesId]?.state).toBe('ok');
      expect(customStore.getState().annotations).toHaveLength(1);
    });

    it('preserves an independent PDF document, its 90° layout, and its open tab when relink collides (#214)', async () => {
      const pdfBackend = createMemoryBackend({
        library: {
          '/docs/a.pdf': new TextEncoder().encode('%PDF-1.4\na'),
          '/docs/b.pdf': new TextEncoder().encode('%PDF-1.4\nb'),
        },
      });
      const pdfStore = createStudySyncStore(pdfBackend);
      await pdfStore.getState().initialize();

      await pdfStore.getState().openDocument(); // a.pdf
      const aId = pdfStore.getState().activeDocumentId as string;
      await pdfStore.getState().openDocument(); // b.pdf
      const bId = pdfStore.getState().activeDocumentId as string;
      await pdfStore.getState().savePdfLayout(bId, {
        displayMode: 'continuous',
        zoomMode: 'fit-width',
        scale: 1,
        rotation: 90,
        coverPageAlone: false,
      });

      // Next pick in picker wraps to a.pdf, then b.pdf: advance once so relink picks b.pdf.
      await pdfBackend.pickDocument();
      const relinkResult = await pdfStore.getState().relinkDocument(aId, false);
      expect(relinkResult).toBeNull();
      expect(pdfStore.getState().error).toMatch(/"b"/);
      expect(pdfStore.getState().documents.some((d) => d.id === bId)).toBe(true);
      expect(pdfStore.getState().openDocumentIds).toContain(bId);
      expect(pdfStore.getState().pdfLayouts[bId]?.rotation).toBe(90);
      expect((await pdfBackend.getPdfLayout(bId)).rotation).toBe(90);
    });

    it('discards an in-flight native drop whose duplicate was removed by relinkDocument (#214)', async () => {
      let emitDrop: ((event: FileDropEvent) => void) | undefined;
      let notesBytes = new TextEncoder().encode('original notes');
      const baseBackend = createMemoryBackend({
        library: {
          '/docs/notes.md': async () => notesBytes,
          '/docs/staged.md': new TextEncoder().encode('updated notes v2'),
        },
      });
      const nativeBackend: StudyBackend = {
        ...baseBackend,
        onFileDrop(listener) {
          emitDrop = listener;
          return () => undefined;
        },
      };
      const nativeStore = createStudySyncStore(nativeBackend);
      await nativeStore.getState().initialize();

      await nativeStore.getState().openDocument(); // notes.md
      const notesId = nativeStore.getState().activeDocumentId as string;
      const originalHash = nativeStore.getState().documents.find((d) => d.id === notesId)!.fileHash;
      nativeStore.getState().setSelection({
        documentId: notesId,
        anchor: { format: 'txt', startByteOffset: 0, endByteOffset: 8, lineIndex: 0 },
        text: 'original',
        imagePng: null,
        sourceFileHash: originalHash,
      });
      await nativeStore.getState().createAnnotationFromSelection();

      // Seed same-source legacy empty duplicate at `/docs/notes.md`.
      await nativeStore.getState().openDocument(); // staged.md
      const dupId = nativeStore.getState().activeDocumentId as string;
      notesBytes = new TextEncoder().encode('updated notes v2');
      await nativeStore.getState().openDocument(); // notes.md -> associates dupId with /docs/notes.md
      const dupSnapshot = nativeStore.getState().documents.find((d) => d.id === dupId)!;
      expect(dupSnapshot.filePath).toBe('/docs/notes.md');
      nativeStore.getState().closeDocument(dupId);

      // Suspend two native drops on `listDocuments()`:
      // 1) Stale pre-delete snapshot containing `dupSnapshot`
      // 2) Authoritative post-delete list omitting `dupId`
      const preDeleteList = await nativeBackend.listDocuments();
      let resolveStaleDrop!: (docs: StudyDocument[]) => void;
      let resolvePostDeleteDrop!: (docs: StudyDocument[]) => void;
      const listSpy = vi
        .spyOn(nativeBackend, 'listDocuments')
        .mockImplementationOnce(
          () =>
            new Promise<StudyDocument[]>((resolve) => {
              resolveStaleDrop = resolve;
            }),
        )
        .mockImplementationOnce(
          () =>
            new Promise<StudyDocument[]>((resolve) => {
              resolvePostDeleteDrop = resolve;
            }),
        );

      emitDrop?.({ type: 'drop', documents: [dupSnapshot], errors: [] });
      emitDrop?.({ type: 'drop', documents: [dupSnapshot], errors: [] });

      // Complete relink while both drops are suspended -> backend deletes `dupId`.
      const relinked = await nativeStore.getState().relinkDocument(notesId, true);
      expect(relinked?.removedDocumentId).toBe(dupId);
      const postDeleteList = await baseBackend.listDocuments();
      expect(postDeleteList.some((d) => d.id === dupId)).toBe(false);

      // Release both delayed drop responses.
      resolveStaleDrop(preDeleteList);
      resolvePostDeleteDrop(postDeleteList);
      await new Promise((resolve) => setTimeout(resolve, 0));

      // `dupId` must NEVER reappear in documents, open tabs, active tab, or persisted session.
      expect(nativeStore.getState().documents.some((d) => d.id === dupId)).toBe(false);
      expect(nativeStore.getState().openDocumentIds).not.toContain(dupId);
      expect(nativeStore.getState().activeDocumentId).not.toBe(dupId);
      const persisted = await nativeBackend.getWorkspaceSession();
      expect(persisted.openDocumentIds).not.toContain(dupId);
      expect(persisted.activeDocumentId).not.toBe(dupId);

      listSpy.mockRestore();
    });

    it('verifies source before activating a known native-dropped document reopened via an equivalent path (#214)', async () => {
      let emitDrop: ((event: FileDropEvent) => void) | undefined;
      const baseBackend = createMemoryBackend({
        library: {
          '/alias/notes.md': new TextEncoder().encode('original notes'),
          '/alias/clean.md': new TextEncoder().encode('unchanged notes'),
        },
      });
      const nativeBackend: StudyBackend = {
        ...baseBackend,
        onFileDrop(listener) {
          emitDrop = listener;
          return () => undefined;
        },
      };
      const nativeStore = createStudySyncStore(nativeBackend);
      await nativeStore.getState().initialize();

      await nativeStore.getState().openDocument(); // /alias/notes.md
      const notesId = nativeStore.getState().activeDocumentId as string;
      const notesOrig = nativeStore.getState().documents.find((d) => d.id === notesId)!;
      await nativeStore.getState().openDocument(); // /alias/clean.md
      const cleanId = nativeStore.getState().activeDocumentId as string;
      const cleanOrig = nativeStore.getState().documents.find((d) => d.id === cleanId)!;

      // Close both tabs so reopening via equivalent real path must open them fresh.
      nativeStore.getState().closeDocument(notesId);
      nativeStore.getState().closeDocument(cleanId);

      // 1) Edited file reopened via canonical real path (`/real/notes.md` != `/alias/notes.md`):
      //    backend returns same id, old hash, updated canonical path. Suspend verifyDocumentSource
      //    and assert the tab is never activated or marked `ok` before verification settles on `changed`.
      const notesAtRealPath: StudyDocument = { ...notesOrig, filePath: '/real/notes.md' };
      const allDocs = await baseBackend.listDocuments();
      const listSpy = vi
        .spyOn(nativeBackend, 'listDocuments')
        .mockResolvedValueOnce(allDocs.map((d) => (d.id === notesId ? notesAtRealPath : d)));

      let resolveVerify!: (
        status: Awaited<ReturnType<StudyBackend['verifyDocumentSource']>>,
      ) => void;
      const verifySpy = vi.spyOn(nativeBackend, 'verifyDocumentSource').mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveVerify = resolve;
          }),
      );

      const observedWhenOpen: Array<string | undefined> = [];
      const unsubscribe = nativeStore.subscribe((state) => {
        if (state.openDocumentIds.includes(notesId)) {
          observedWhenOpen.push(state.documentSourceStatuses[notesId]?.state);
        }
      });

      emitDrop?.({ type: 'drop', documents: [notesAtRealPath], errors: [] });
      await new Promise((resolve) => setTimeout(resolve, 0));

      // While verification is pending, the tab must not open or flash `ok`.
      expect(nativeStore.getState().openDocumentIds).not.toContain(notesId);
      expect(nativeStore.getState().activeDocumentId).not.toBe(notesId);
      expect(observedWhenOpen).toEqual([]);

      resolveVerify({
        documentId: notesId,
        state: 'changed',
        currentFileHash: 'edited-hash-v2',
        fileSizeBytes: 24,
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      unsubscribe();

      expect(nativeStore.getState().openDocumentIds).toContain(notesId);
      expect(nativeStore.getState().activeDocumentId).toBe(notesId);
      expect(nativeStore.getState().documents.find((d) => d.id === notesId)?.filePath).toBe(
        '/real/notes.md',
      );
      expect(nativeStore.getState().documentSourceStatuses[notesId]?.state).toBe('changed');
      expect(observedWhenOpen).toEqual(['changed']);

      // 2) Control case: unchanged file reopened via equivalent real path enters the reader cleanly as `ok`.
      const cleanAtRealPath: StudyDocument = { ...cleanOrig, filePath: '/real/clean.md' };
      listSpy.mockResolvedValueOnce(allDocs.map((d) => (d.id === cleanId ? cleanAtRealPath : d)));
      verifySpy.mockResolvedValueOnce({
        documentId: cleanId,
        state: 'ok',
        currentFileHash: cleanOrig.fileHash,
        fileSizeBytes: 15,
      });

      emitDrop?.({ type: 'drop', documents: [cleanAtRealPath], errors: [] });
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(nativeStore.getState().openDocumentIds).toContain(cleanId);
      expect(nativeStore.getState().activeDocumentId).toBe(cleanId);
      expect(nativeStore.getState().documents.find((d) => d.id === cleanId)?.filePath).toBe(
        '/real/clean.md',
      );
      expect(nativeStore.getState().documentSourceStatuses[cleanId]?.state).toBe('ok');
      expect(nativeStore.getState().relinkedNonceByDocumentId[cleanId]).toBe(1);

      listSpy.mockRestore();
      verifySpy.mockRestore();
    });

    it('lets the user cancel or choose which PDF layout to keep when merging a legacy duplicate (#214)', async () => {
      let paperBytes = new TextEncoder().encode('%PDF-1.4\npaper-v1');
      let tempBytes = new TextEncoder().encode('%PDF-1.4\npaper-v2');
      const pdfBackend = createMemoryBackend({
        library: {
          '/docs/paper.pdf': async () => paperBytes,
          '/docs/other.pdf': new TextEncoder().encode('%PDF-1.4\nother'),
          '/docs/temp.pdf': async () => tempBytes,
        },
      });
      const pdfStore = createStudySyncStore(pdfBackend);
      await pdfStore.getState().initialize();

      await pdfStore.getState().openDocument(); // paper.pdf
      const paperId = pdfStore.getState().activeDocumentId as string;
      const paperOriginalHash = pdfStore
        .getState()
        .documents.find((d) => d.id === paperId)!.fileHash;
      await pdfStore.getState().loadPdfLayout(paperId);
      const bm = (await pdfStore.getState().addBookmark(
        paperId,
        {
          format: 'pdf',
          pageIndex: 0,
          rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.05 }],
        },
        'Page 1',
        paperOriginalHash,
      ))!;

      await pdfStore.getState().openDocument(); // other.pdf
      const otherId = pdfStore.getState().activeDocumentId as string;
      await pdfStore.getState().savePdfLayout(otherId, {
        displayMode: 'two-page',
        zoomMode: 'fit-width',
        scale: 1,
        rotation: 0,
        coverPageAlone: false,
      });

      // Seed same-source legacy duplicate holding v2 and inheriting two-page, then rotate `other.pdf`.
      await pdfStore.getState().openDocument(); // temp.pdf
      const dupId = pdfStore.getState().activeDocumentId as string;
      paperBytes = new TextEncoder().encode('%PDF-1.4\npaper-v2');
      await pdfStore.getState().openDocument(); // wraps to paper.pdf -> associates dupId with /docs/paper.pdf
      await pdfStore.getState().loadPdfLayout(dupId);
      expect(pdfStore.getState().pdfLayouts[dupId]?.displayMode).toBe('two-page');
      await pdfStore.getState().savePdfLayout(otherId, {
        displayMode: 'two-page',
        zoomMode: 'fit-width',
        scale: 1,
        rotation: 90,
        coverPageAlone: false,
      });

      // Reopen `/docs/paper.pdf`: selects bookmarked `paperId` on `changed`.
      tempBytes = new TextEncoder().encode('%PDF-1.4\ntemp-other');
      await pdfStore.getState().openDocument(); // other.pdf
      await pdfStore.getState().openDocument(); // temp.pdf
      await pdfStore.getState().openDocument(); // paper.pdf
      expect(pdfStore.getState().activeDocumentId).toBe(paperId);
      expect(pdfStore.getState().documentSourceStatuses[paperId]?.state).toBe('changed');

      // 1) Initial relink pauses with `pendingRelinkLayoutConflicts[paperId]` and touches nothing.
      const paused = await pdfStore.getState().relinkDocument(paperId, true);
      expect(paused?.layoutConflict?.duplicateDocumentId).toBe(dupId);
      expect(
        pdfStore.getState().pendingRelinkLayoutConflicts[paperId]?.conflict.duplicateLayout
          .displayMode,
      ).toBe('two-page');
      expect(pdfStore.getState().documentSourceStatuses[paperId]?.state).toBe('changed');
      expect(pdfStore.getState().documents.some((d) => d.id === dupId)).toBe(true);

      // 2) Cancel clears the pending prompt while leaving both documents and layouts untouched.
      pdfStore.getState().cancelRelinkLayoutConflict(paperId);
      expect(pdfStore.getState().pendingRelinkLayoutConflicts[paperId]).toBeUndefined();
      expect(pdfStore.getState().documents.some((d) => d.id === dupId)).toBe(true);
      expect(pdfStore.getState().pdfLayouts[paperId]?.displayMode).toBe('continuous');
      expect(pdfStore.getState().pdfLayouts[dupId]?.displayMode).toBe('two-page');

      // 3) If the duplicate's layout mutates while the dialog is open, confirming the stale
      //    snapshot refreshes `pendingRelinkLayoutConflicts[paperId]` with zero writes.
      const staleConflict = paused!.layoutConflict!;
      await pdfStore.getState().savePdfLayout(dupId, {
        displayMode: 'two-page',
        zoomMode: 'fit-width',
        scale: 1,
        rotation: 90,
        coverPageAlone: false,
      });
      const refreshed = await pdfStore.getState().relinkDocument(paperId, true, {
        choice: 'keep-duplicate',
        originalFileHash: staleConflict.originalFileHash,
        targetFileHash: staleConflict.targetFileHash,
        duplicateDocumentId: staleConflict.duplicateDocumentId,
        originalLayout: staleConflict.originalLayout,
        duplicateLayout: staleConflict.duplicateLayout,
      });
      expect(refreshed?.layoutConflict?.duplicateLayout.rotation).toBe(90);
      expect(pdfStore.getState().pendingRelinkLayoutConflicts[paperId]?.refreshedAfterChange).toBe(
        true,
      );
      expect(pdfStore.getState().documents.some((d) => d.id === dupId)).toBe(true);
      expect(pdfStore.getState().pdfLayouts[paperId]?.displayMode).toBe('continuous');

      // 4) Choosing `keep-duplicate` bound to the fresh snapshot commits atomically, updates
      //    `paperId`'s layout to two-page + 90°, removes `dupId` from store & tabs, and keeps
      //    `paperId`'s ID and bookmark.
      const freshConflict = refreshed!.layoutConflict!;
      const resolved = await pdfStore.getState().relinkDocument(paperId, true, {
        choice: 'keep-duplicate',
        originalFileHash: freshConflict.originalFileHash,
        targetFileHash: freshConflict.targetFileHash,
        duplicateDocumentId: freshConflict.duplicateDocumentId,
        originalLayout: freshConflict.originalLayout,
        duplicateLayout: freshConflict.duplicateLayout,
      });
      expect(resolved?.layoutConflict).toBeUndefined();
      expect(resolved?.removedDocumentId).toBe(dupId);
      expect(pdfStore.getState().pendingRelinkLayoutConflicts[paperId]).toBeUndefined();
      expect(pdfStore.getState().documents.some((d) => d.id === dupId)).toBe(false);
      expect(pdfStore.getState().openDocumentIds).not.toContain(dupId);
      expect(pdfStore.getState().pdfLayouts[paperId]?.displayMode).toBe('two-page');
      expect(pdfStore.getState().pdfLayouts[paperId]?.rotation).toBe(90);
      expect((await pdfBackend.getPdfLayout(paperId)).displayMode).toBe('two-page');
      expect((await pdfBackend.getPdfLayout(paperId)).rotation).toBe(90);
      expect(pdfStore.getState().bookmarks.some((b) => b.id === bm.id)).toBe(true);
      expect(pdfStore.getState().documentSourceStatuses[paperId]?.state).toBe('ok');
    });
  });

  describe('non-blocking launch verification and windowed TXT hash reuse (#218)', () => {
    it('becomes ready without waiting for verifyDocumentSource, verifies active tab first, and applies changed/missing results', async () => {
      const launchBackend = createMemoryBackend({
        library: {
          '/lib/bg.pdf': new TextEncoder().encode('%PDF-1.4\nbg'),
          '/lib/active.pdf': new TextEncoder().encode('%PDF-1.4\nactive'),
        },
      });
      const bgDoc = (await launchBackend.pickDocument())!.document;
      const activeDoc = (await launchBackend.pickDocument())!.document;
      await launchBackend.saveWorkspaceSession({
        openDocumentIds: [bgDoc.id, activeDoc.id],
        activeDocumentId: activeDoc.id,
        immersive: false,
      });

      const verifyOrder: string[] = [];
      const resolvers = new Map<
        string,
        (status: Awaited<ReturnType<StudyBackend['verifyDocumentSource']>>) => void
      >();
      vi.spyOn(launchBackend, 'verifyDocumentSource').mockImplementation((documentId) => {
        verifyOrder.push(documentId);
        return new Promise((resolve) => {
          resolvers.set(documentId, resolve);
        });
      });

      const launchStore = createStudySyncStore(launchBackend);
      await launchStore.getState().initialize();

      // Workspace is ready and restored tabs are present BEFORE any verify promise resolves.
      expect(launchStore.getState().status).toBe('ready');
      expect(launchStore.getState().openDocumentIds).toEqual([bgDoc.id, activeDoc.id]);
      expect(launchStore.getState().activeDocumentId).toBe(activeDoc.id);
      expect(launchStore.getState().documentSourceStatuses).toEqual({});

      // Active tab is verified first before background tabs start.
      await vi.waitFor(() => {
        expect(verifyOrder).toEqual([activeDoc.id]);
      });

      resolvers.get(activeDoc.id)!({
        documentId: activeDoc.id,
        state: 'changed',
        currentFileHash: 'edited-hash',
        fileSizeBytes: 123,
      });

      await vi.waitFor(() => {
        expect(launchStore.getState().documentSourceStatuses[activeDoc.id]?.state).toBe('changed');
        expect(verifyOrder).toEqual([activeDoc.id, bgDoc.id]);
      });

      resolvers.get(bgDoc.id)!({
        documentId: bgDoc.id,
        state: 'missing',
        currentFileHash: null,
        fileSizeBytes: null,
      });

      await vi.waitFor(() => {
        expect(launchStore.getState().documentSourceStatuses[bgDoc.id]?.state).toBe('missing');
      });
    });

    it('reuses windowed TXT openTextWindowSession hash check at launch while still verifying small and missing TXT tabs', async () => {
      let missingFilePresent = true;
      const launchBackend = createMemoryBackend({
        largeTextThresholdBytes: 24,
        library: {
          '/lib/huge.txt': new TextEncoder().encode(
            'Chapter 1\nThis text exceeds the 24-byte windowed threshold.\n',
          ),
          '/lib/small.txt': new TextEncoder().encode('tiny note'),
          '/lib/gone.txt': async () => {
            if (!missingFilePresent) throw new Error('ENOENT: missing file');
            return new TextEncoder().encode('temporary file that will be deleted before launch');
          },
        },
      });
      const hugeDoc = (await launchBackend.pickDocument())!.document;
      const smallDoc = (await launchBackend.pickDocument())!.document;
      const goneDoc = (await launchBackend.pickDocument())!.document;
      missingFilePresent = false;

      await launchBackend.saveWorkspaceSession({
        openDocumentIds: [hugeDoc.id, smallDoc.id, goneDoc.id],
        activeDocumentId: hugeDoc.id,
        immersive: false,
      });

      const verifySpy = vi.spyOn(launchBackend, 'verifyDocumentSource');
      const launchStore = createStudySyncStore(launchBackend);
      const unregisterWorkspace = launchStore.getState().registerWorkspaceHost();
      try {
        await launchStore.getState().initialize();
        expect(launchStore.getState().status).toBe('ready');
        // Restored TXT tabs wait for `openTextWindowSession` instead of starting a duplicate hash pass.
        expect(verifySpy).not.toHaveBeenCalled();

        // 1. Windowed TXT (> threshold): `openTextWindowSession` verifies the hash in one pass.
        const hugeSession = await launchStore.getState().content.openTextWindowSession!(
          hugeDoc.id,
          null,
        );
        expect(hugeSession).not.toBeNull();
        expect(launchStore.getState().documentSourceStatuses[hugeDoc.id]?.state).toBe('ok');
        expect(verifySpy).not.toHaveBeenCalledWith(hugeDoc.id);

        // 2. Small TXT (<= threshold): `openTextWindowSession` returns null, triggering verification.
        const smallSession = await launchStore.getState().content.openTextWindowSession!(
          smallDoc.id,
          null,
        );
        expect(smallSession).toBeNull();
        await vi.waitFor(() => {
          expect(launchStore.getState().documentSourceStatuses[smallDoc.id]?.state).toBe('ok');
        });
        expect(verifySpy).toHaveBeenCalledWith(smallDoc.id);

        // 3. Missing TXT: `openTextWindowSession` fails and triggers verification -> `missing`.
        await expect(
          launchStore.getState().content.openTextWindowSession!(goneDoc.id, null),
        ).rejects.toThrow();
        await vi.waitFor(() => {
          expect(launchStore.getState().documentSourceStatuses[goneDoc.id]?.state).toBe('missing');
        });
        expect(verifySpy).toHaveBeenCalledWith(goneDoc.id);
      } finally {
        unregisterWorkspace();
      }
    });

    it('coalesces overlapping launch, tab-switch, jump, and windowed-TXT verifications and allows retry after failure (#218)', async () => {
      // 1. Overlapping launch verify + tab switch + annotation/node/bookmark jumps call
      //    `verifyDocumentSource` only once for the same document version, and recover on retry.
      const backend = createMemoryBackend({
        library: {
          '/lib/doc-a.pdf': new TextEncoder().encode('%PDF-1.4\ndoc-a'),
          '/lib/doc-b.pdf': new TextEncoder().encode('%PDF-1.4\ndoc-b'),
        },
      });
      const setupStore = createStudySyncStore(backend);
      await setupStore.getState().initialize();
      await setupStore.getState().openDocument();
      const docA = setupStore.getState().activeDocumentId!;
      await setupStore.getState().openDocument();
      const docB = setupStore.getState().activeDocumentId!;
      setupStore.getState().activateDocument(docA);

      setupStore.getState().setSelection({
        documentId: docA,
        anchor: {
          format: 'pdf',
          pageIndex: 0,
          rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.05 }],
        },
        text: 'Excerpt A',
        imagePng: null,
      });
      await setupStore.getState().excerptSelection();
      const annotationId = setupStore.getState().annotations[0]!.id;
      const nodeId = setupStore.getState().nodes[0]!.id;
      const bookmark = (await setupStore.getState().addBookmark(
        docA,
        {
          format: 'pdf',
          pageIndex: 0,
          rects: [{ x: 0.1, y: 0.2, width: 0.2, height: 0.05 }],
        },
        'Bookmark A',
      ))!;

      await backend.saveWorkspaceSession({
        openDocumentIds: [docA, docB],
        activeDocumentId: docA,
        immersive: false,
      });

      let rejectFirstA!: (err: unknown) => void;
      let callsForA = 0;
      const origVerify = backend.verifyDocumentSource.bind(backend);
      vi.spyOn(backend, 'verifyDocumentSource').mockImplementation((documentId) => {
        if (documentId === docA) {
          callsForA += 1;
          if (callsForA === 1) {
            return new Promise((_resolve, reject) => {
              rejectFirstA = reject;
            });
          }
        }
        return origVerify(documentId);
      });

      const launchStore = createStudySyncStore(backend);
      await launchStore.getState().initialize();
      await vi.waitFor(() => expect(callsForA).toBe(1));

      // Trigger tab switch and all three jump entry points while launch verify is still in flight.
      launchStore.getState().activateDocument(docB);
      launchStore.getState().activateDocument(docA);
      launchStore.getState().jumpToAnnotation(annotationId);
      launchStore.getState().jumpToNode(nodeId, annotationId);
      launchStore.getState().jumpToBookmark(bookmark.id);
      await Promise.resolve();
      await Promise.resolve();
      expect(callsForA).toBe(1);

      // First-round failure records error state and clears in-flight slot so retry succeeds.
      rejectFirstA(new Error('temporary read error'));
      await vi.waitFor(() => {
        expect(launchStore.getState().documentSourceVerifications[docA]).toEqual({
          phase: 'error',
          message: 'temporary read error',
        });
      });

      const retried = await launchStore.getState().verifyDocumentSource(docA);
      expect(retried?.state).toBe('ok');
      expect(callsForA).toBe(2);
      expect(launchStore.getState().documentSourceVerifications[docA]?.phase).toBe('verified');

      // 2. While a windowed TXT `openTextWindowSession` is in flight, a jump/switch waits on
      //    the indexing pass instead of firing a duplicate `verifyDocumentSource`.
      const txtBackend = createMemoryBackend({
        largeTextThresholdBytes: 24,
        library: {
          '/lib/huge-launch.txt': new TextEncoder().encode(
            'Chapter 1\nThis text exceeds the 24-byte windowed threshold for coalescing.\n',
          ),
        },
      });
      const txtSetup = createStudySyncStore(txtBackend);
      await txtSetup.getState().initialize();
      await txtSetup.getState().openDocument();
      const hugeId = txtSetup.getState().activeDocumentId!;
      const hugeBookmark = (await txtSetup
        .getState()
        .addBookmark(
          hugeId,
          { format: 'txt', startByteOffset: 0, endByteOffset: 9, lineIndex: 0 },
          'Start',
        ))!;
      await txtBackend.saveWorkspaceSession({
        openDocumentIds: [hugeId],
        activeDocumentId: hugeId,
        immersive: false,
      });

      const origOpenWindow = txtBackend.openTextWindowSession!.bind(txtBackend);
      let releaseWindowOpen!: () => void;
      const windowGate = new Promise<void>((resolve) => {
        releaseWindowOpen = resolve;
      });
      vi.spyOn(txtBackend, 'openTextWindowSession').mockImplementationOnce(
        async (documentId, encoding, signal) => {
          await windowGate;
          return origOpenWindow(documentId, encoding, signal);
        },
      );
      const txtVerifySpy = vi.spyOn(txtBackend, 'verifyDocumentSource');

      const txtLaunch = createStudySyncStore(txtBackend);
      const unregister = txtLaunch.getState().registerWorkspaceHost();
      try {
        await txtLaunch.getState().initialize();
        const openPromise = txtLaunch.getState().content.openTextWindowSession!(hugeId, null);

        // Jump while windowed TXT indexing is still in progress.
        txtLaunch.getState().jumpToBookmark(hugeBookmark.id);
        await Promise.resolve();
        await Promise.resolve();
        expect(txtVerifySpy).not.toHaveBeenCalled();

        releaseWindowOpen();
        const info = await openPromise;
        expect(info).not.toBeNull();
        await Promise.resolve();
        await Promise.resolve();
        expect(txtLaunch.getState().documentSourceStatuses[hugeId]?.state).toBe('ok');
        expect(txtLaunch.getState().documentSourceVerifications[hugeId]?.phase).toBe('verified');
        expect(txtVerifySpy).not.toHaveBeenCalled();
      } finally {
        unregister();
      }
    });

    it('keeps verification gate closed when reopening a pending known document via openDocument() or native drop fails, preserves earlier changed/missing, and opens healthy mixed-drop siblings (#218)', async () => {
      // 1. Reopen pending known tab via `openDocument()` when a distinct 2nd verify rejects
      //    before the launch verify finishes: gate stays closed (content & writes blocked,
      //    retryable error shown) and releasing the earlier launch verify with `changed`
      //    transitions directly into recovery.
      const runPickerCase = async (firstOutcome: 'changed' | 'missing') => {
        const backend = createMemoryBackend({
          library: {
            '/lib/restored.pdf': new TextEncoder().encode('%PDF-1.4\nrestored'),
          },
        });
        const doc = (await backend.pickDocument())!.document;
        await backend.saveWorkspaceSession({
          openDocumentIds: [doc.id],
          activeDocumentId: doc.id,
          immersive: false,
        });

        let resolveFirst!: (
          status: Awaited<ReturnType<StudyBackend['verifyDocumentSource']>>,
        ) => void;
        let firstStarted = false;
        let verifyCallCount = 0;
        vi.spyOn(backend, 'verifyDocumentSource').mockImplementation(() => {
          verifyCallCount += 1;
          if (verifyCallCount === 1) {
            firstStarted = true;
            return new Promise((resolve) => {
              resolveFirst = resolve;
            });
          }
          return Promise.reject(new Error('second verify transient failure'));
        });
        // Reopening the same known doc via `pickDocument` (with a canonicalized path alias
        // so the 2nd check runs independently and fails while launch verify #1 is still in flight).
        vi.spyOn(backend, 'pickDocument').mockResolvedValueOnce({
          document: {
            ...doc,
            filePath: '/lib/restored.pdf',
          },
        });

        const loadSpy = vi.spyOn(backend, 'loadDocumentSource');
        const cursorSpy = vi.spyOn(backend, 'updateDocumentCursor');
        const bookmarkSpy = vi.spyOn(backend, 'createBookmark');

        const s = createStudySyncStore(backend);
        await s.getState().initialize();
        await vi.waitFor(() => expect(firstStarted).toBe(true));

        // Trigger same-version reopen via `openDocument()` -> reuses in-flight launch verify!
        const reopenSameVersionPromise = s.getState().openDocument();
        await Promise.resolve();
        await Promise.resolve();
        expect(verifyCallCount).toBe(1);

        // Now resolve #1 as changed/missing -> both launch and reopen see recovery!
        resolveFirst({
          documentId: doc.id,
          state: firstOutcome,
          currentFileHash: firstOutcome === 'changed' ? 'edited-hash' : null,
          fileSizeBytes: firstOutcome === 'changed' ? 123 : null,
        });
        await reopenSameVersionPromise;
        expect(s.getState().documentSourceStatuses[doc.id]?.state).toBe(firstOutcome);
        expect(s.getState().documentSourceVerifications[doc.id]?.phase).toBe('verified');
        expect(loadSpy).not.toHaveBeenCalled();
        expect(cursorSpy).not.toHaveBeenCalled();
        expect(bookmarkSpy).not.toHaveBeenCalled();
      };

      await runPickerCase('changed');
      await runPickerCase('missing');

      // 2. Native drop (mixed batch: pending known doc whose 2nd verify fails + brand-new
      //    healthy doc) AND picker reopen when a separate 2nd verify fails BEFORE launch
      //    verify #1 settles: content & writes remain blocked, healthy sibling opens cleanly,
      //    and releasing launch verify #1 with `changed`/`missing` enters recovery.
      const runSeparateFailCase = async (
        entry: 'picker' | 'native-drop',
        firstOutcome: 'changed' | 'missing',
      ) => {
        const backend = createMemoryBackend({
          library: {
            '/lib/pending-known.pdf': new TextEncoder().encode('%PDF-1.4\npending'),
            '/lib/fresh-sibling.pdf': new TextEncoder().encode('%PDF-1.4\nsibling'),
          },
        });
        const pendingDoc = (await backend.pickDocument())!.document;
        await backend.saveWorkspaceSession({
          openDocumentIds: [pendingDoc.id],
          activeDocumentId: pendingDoc.id,
          immersive: false,
        });

        let emitDrop: ((event: FileDropEvent) => void) | undefined;
        let resolveFirst!: (
          status: Awaited<ReturnType<StudyBackend['verifyDocumentSource']>>,
        ) => void;
        let rejectSecond!: (err: unknown) => void;
        let verifyCalls = 0;

        const customBackend: StudyBackend = {
          ...backend,
          verifyDocumentSource(id) {
            if (id === pendingDoc.id) {
              verifyCalls += 1;
              if (verifyCalls === 1) {
                return new Promise((resolve) => {
                  resolveFirst = resolve;
                });
              }
              return new Promise((_resolve, reject) => {
                rejectSecond = reject;
              });
            }
            return backend.verifyDocumentSource(id);
          },
          onFileDrop(listener) {
            emitDrop = listener;
            return () => undefined;
          },
        };

        const loadSpy = vi.spyOn(customBackend, 'loadDocumentSource');
        const cursorSpy = vi.spyOn(customBackend, 'updateDocumentCursor');
        const bookmarkSpy = vi.spyOn(customBackend, 'createBookmark');

        const s = createStudySyncStore(customBackend);
        await s.getState().initialize();
        await vi.waitFor(() => expect(verifyCalls).toBe(1));

        // Force a 2nd independent verify by temporarily giving the reopened copy an alias path
        // (or letting a concurrent verify run) — then reject #2 BEFORE #1 settles.
        let siblingDoc: StudyDocument | null = null;
        if (entry === 'picker') {
          vi.spyOn(customBackend, 'pickDocument').mockResolvedValueOnce({
            document: {
              ...pendingDoc,
              filePath: '/lib/pending-known.pdf',
            },
          });
          // Simulate a second verify request arriving independently (e.g. different lock/alias):
          // first verify is still suspended; trigger reopen with a canonicalized alias path that
          // misses in-flight reuse and rejects!
          vi.spyOn(customBackend, 'pickDocument').mockReset();
          vi.spyOn(customBackend, 'pickDocument').mockResolvedValueOnce({
            document: {
              ...pendingDoc,
              filePath: '/lib/alias-pending-known.pdf',
            },
          });
          const openPromise = s.getState().openDocument();
          await vi.waitFor(() => expect(verifyCalls).toBe(2));
          rejectSecond(new Error('picker verify failed'));
          await openPromise;
        } else {
          const { documents: registeredSibling } = await backend.dropFiles([
            new File(['%PDF-1.4\nsibling'], 'fresh-sibling.pdf', { type: 'application/pdf' }),
          ]);
          siblingDoc = registeredSibling[0]!;
          const aliasPending = { ...pendingDoc, filePath: '/lib/alias-pending-known.pdf' };
          vi.spyOn(customBackend, 'listDocuments').mockResolvedValueOnce([
            aliasPending,
            siblingDoc,
          ]);
          emitDrop?.({
            type: 'drop',
            batchSeq: 1,
            documents: [aliasPending, siblingDoc],
            errors: [],
          });
          await vi.waitFor(() => expect(verifyCalls).toBe(2));
          rejectSecond(new Error('drop verify failed'));
          await vi.waitFor(() => {
            expect(s.getState().openDocumentIds).toContain(siblingDoc!.id);
          });
        }

        // After the 2nd verify failed, pendingDoc MUST remain gated (never synthesized as `ok`),
        // content loading and writes must be blocked, and Retry error state must be shown.
        expect(s.getState().documentSourceStatuses[pendingDoc.id]).toBeUndefined();
        expect(s.getState().documentSourceVerifications[pendingDoc.id]?.phase).toBe('error');
        await expect(s.getState().content.loadDocumentSource(pendingDoc)).rejects.toMatchObject({
          code: 'stream_cancelled',
        });
        expect(loadSpy).not.toHaveBeenCalled();
        s.getState().reportCursor(
          pendingDoc.id,
          { format: 'pdf', pageIndex: 0, rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.05 }] },
          0.5,
        );
        expect(
          await s.getState().addBookmark(
            pendingDoc.id,
            {
              format: 'pdf',
              pageIndex: 0,
              rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.05 }],
            },
            'Blocked',
          ),
        ).toBeNull();
        expect(cursorSpy).not.toHaveBeenCalled();
        expect(bookmarkSpy).not.toHaveBeenCalled();

        // In mixed native drop, the healthy sibling opens normally and is verified.
        if (siblingDoc) {
          expect(s.getState().documentSourceStatuses[siblingDoc.id]?.state).toBe('ok');
          expect(s.getState().documentSourceVerifications[siblingDoc.id]?.phase).toBe('verified');
        }

        // Now test same-path failure preserving launch verify #1's seq: simulate a fresh store
        // where #2 fails on the SAME path (e.g. cold drop before launch verify registered) and
        // #1 subsequently resolves with `changed` / `missing` -> enters recovery!
        resolveFirst({
          documentId: pendingDoc.id,
          state: firstOutcome,
          currentFileHash: firstOutcome === 'changed' ? 'edited-v2' : null,
          fileSizeBytes: firstOutcome === 'changed' ? 77 : null,
        });
        await Promise.resolve();
        await Promise.resolve();
      };

      await runSeparateFailCase('picker', 'changed');
      await runSeparateFailCase('native-drop', 'missing');

      // 3. Same-path sequence preservation: when a known-doc reopen verify fails for the SAME
      //    `(filePath, fileHash)` while launch verify #1 is in flight, releasing #1 with
      //    `changed` or `missing` MUST transition the tab to recovery instead of being ignored!
      for (const firstOutcome of ['changed', 'missing'] as const) {
        const backend = createMemoryBackend({
          library: {
            '/lib/same-path.pdf': new TextEncoder().encode('%PDF-1.4\nsame-path'),
          },
        });
        const doc = (await backend.pickDocument())!.document;
        await backend.saveWorkspaceSession({
          openDocumentIds: [doc.id],
          activeDocumentId: doc.id,
          immersive: false,
        });

        let emitDrop: ((event: FileDropEvent) => void) | undefined;
        let resolveLaunchVerify!: (
          status: Awaited<ReturnType<StudyBackend['verifyDocumentSource']>>,
        ) => void;
        let rejectDropVerify!: (err: unknown) => void;
        let calls = 0;

        const customBackend: StudyBackend = {
          ...backend,
          verifyDocumentSource(id) {
            if (id === doc.id) {
              calls += 1;
              if (calls === 1) {
                return new Promise((_resolve, reject) => {
                  rejectDropVerify = reject;
                });
              }
              return new Promise((resolve) => {
                resolveLaunchVerify = resolve;
              });
            }
            return backend.verifyDocumentSource(id);
          },
          onFileDrop(listener) {
            emitDrop = listener;
            return () => undefined;
          },
        };

        const s = createStudySyncStore(customBackend);
        // Queue a cold native drop for the restored known doc BEFORE `initialize()` runs:
        // native drop starts verify call #1, launch starts verify call #2; drop verify #1 fails
        // while launch verify #2 is still pending -> gate stays closed & seq is NOT bumped ->
        // releasing launch verify #2 with `changed`/`missing` MUST enter recovery!
        emitDrop?.({
          type: 'drop',
          batchSeq: 1,
          documents: [doc],
          errors: [],
        });

        await s.getState().initialize();
        await vi.waitFor(() => expect(calls).toBe(2));

        rejectDropVerify(new Error('drop verify failed'));
        await vi.waitFor(() => {
          expect(s.getState().documentSourceVerifications[doc.id]?.phase).toBe('error');
        });
        expect(s.getState().documentSourceStatuses[doc.id]).toBeUndefined();

        resolveLaunchVerify({
          documentId: doc.id,
          state: firstOutcome,
          currentFileHash: firstOutcome === 'changed' ? 'edited-hash' : null,
          fileSizeBytes: firstOutcome === 'changed' ? 99 : null,
        });
        await vi.waitFor(() => {
          expect(s.getState().documentSourceStatuses[doc.id]?.state).toBe(firstOutcome);
          expect(s.getState().documentSourceVerifications[doc.id]?.phase).toBe('verified');
        });
      }
    });

    it('coordinates restored TXT window probe across bookmark-before-viewer, small TXT fallback, close, relink, and index failure (#218)', async () => {
      // 1. Bookmark jump BEFORE `<TxtViewer>` starts `openTextWindowSession` on a large TXT:
      //    jump waits on the pending probe and reuses the single windowed indexing pass (0 verify calls).
      {
        const backend = createMemoryBackend({
          largeTextThresholdBytes: 24,
          library: {
            '/lib/huge-reverse.txt': new TextEncoder().encode(
              'Chapter 1\nThis text exceeds the 24-byte windowed threshold for reverse order.\n',
            ),
          },
        });
        const setup = createStudySyncStore(backend);
        await setup.getState().initialize();
        await setup.getState().openDocument();
        const docId = setup.getState().activeDocumentId!;
        const bm = (await setup
          .getState()
          .addBookmark(
            docId,
            { format: 'txt', startByteOffset: 0, endByteOffset: 9, lineIndex: 0 },
            'Chapter 1',
          ))!;
        await backend.saveWorkspaceSession({
          openDocumentIds: [docId],
          activeDocumentId: docId,
          immersive: false,
        });

        const verifySpy = vi.spyOn(backend, 'verifyDocumentSource');
        const launch = createStudySyncStore(backend);
        const unregister = launch.getState().registerWorkspaceHost();
        try {
          await launch.getState().initialize();

          // Jump fires BEFORE `<TxtViewer>` calls `openTextWindowSession`!
          launch.getState().jumpToBookmark(bm.id);
          await Promise.resolve();
          await Promise.resolve();
          expect(verifySpy).not.toHaveBeenCalled();

          // Now `<TxtViewer>` mounts and runs `openTextWindowSession` -> single pass verifies hash.
          const info = await launch.getState().content.openTextWindowSession!(docId, null);
          expect(info).not.toBeNull();
          await Promise.resolve();
          await Promise.resolve();
          expect(launch.getState().documentSourceStatuses[docId]?.state).toBe('ok');
          expect(launch.getState().documentSourceVerifications[docId]?.phase).toBe('verified');
          expect(verifySpy).not.toHaveBeenCalled();
        } finally {
          unregister();
        }
      }

      // 2. Bookmark jump BEFORE `<TxtViewer>` starts `openTextWindowSession` on a SMALL TXT:
      //    probe returns `null` -> jump and viewer coalesce onto ONE `verifyDocumentSource` call.
      {
        const backend = createMemoryBackend({
          largeTextThresholdBytes: 1024,
          library: {
            '/lib/small-reverse.txt': new TextEncoder().encode('small note'),
          },
        });
        const setup = createStudySyncStore(backend);
        await setup.getState().initialize();
        await setup.getState().openDocument();
        const docId = setup.getState().activeDocumentId!;
        const bm = (await setup
          .getState()
          .addBookmark(
            docId,
            { format: 'txt', startByteOffset: 0, endByteOffset: 5, lineIndex: 0 },
            'Small',
          ))!;
        await backend.saveWorkspaceSession({
          openDocumentIds: [docId],
          activeDocumentId: docId,
          immersive: false,
        });

        const verifySpy = vi.spyOn(backend, 'verifyDocumentSource');
        const launch = createStudySyncStore(backend);
        const unregister = launch.getState().registerWorkspaceHost();
        try {
          await launch.getState().initialize();
          launch.getState().jumpToBookmark(bm.id);
          await Promise.resolve();
          expect(verifySpy).not.toHaveBeenCalled();

          const info = await launch.getState().content.openTextWindowSession!(docId, null);
          expect(info).toBeNull();
          await vi.waitFor(() => {
            expect(launch.getState().documentSourceStatuses[docId]?.state).toBe('ok');
            expect(launch.getState().documentSourceVerifications[docId]?.phase).toBe('verified');
          });
          expect(verifySpy).toHaveBeenCalledTimes(1);
        } finally {
          unregister();
        }
      }

      // 3. Closing tab settles waiting probe cleanly without leaking a verify call.
      {
        const backend = createMemoryBackend({
          largeTextThresholdBytes: 24,
          library: {
            '/lib/close-probe.txt': new TextEncoder().encode(
              'Chapter 1\nExceeds 24-byte threshold for close probe test.\n',
            ),
          },
        });
        const setup = createStudySyncStore(backend);
        await setup.getState().initialize();
        await setup.getState().openDocument();
        const docId = setup.getState().activeDocumentId!;
        await backend.saveWorkspaceSession({
          openDocumentIds: [docId],
          activeDocumentId: docId,
          immersive: false,
        });

        const verifySpy = vi.spyOn(backend, 'verifyDocumentSource');
        const launch = createStudySyncStore(backend);
        const unregister = launch.getState().registerWorkspaceHost();
        try {
          await launch.getState().initialize();
          const waitingVerify = launch.getState().verifyDocumentSource(docId);
          launch.getState().closeDocument(docId);
          expect(await waitingVerify).toBeNull();
          expect(verifySpy).not.toHaveBeenCalled();
        } finally {
          unregister();
        }
      }

      // 4. Relinking while an old `openTextWindowSession` is in flight: old v1 result must NOT
      //    overwrite or release v2's state.
      {
        let onDisk = new TextEncoder().encode(
          'Chapter 1\nVersion 1 exceeds 24-byte threshold for relink test.\n',
        );
        const backend = createMemoryBackend({
          largeTextThresholdBytes: 24,
          library: {
            '/lib/relink-probe.txt': async () => onDisk,
          },
        });
        const setup = createStudySyncStore(backend);
        await setup.getState().initialize();
        await setup.getState().openDocument();
        const docId = setup.getState().activeDocumentId!;
        const v1Hash = setup.getState().documents.find((d) => d.id === docId)!.fileHash;
        await backend.saveWorkspaceSession({
          openDocumentIds: [docId],
          activeDocumentId: docId,
          immersive: false,
        });

        const origOpen = backend.openTextWindowSession!.bind(backend);
        let releaseV1Open!: () => void;
        const v1Gate = new Promise<void>((resolve) => {
          releaseV1Open = resolve;
        });
        vi.spyOn(backend, 'openTextWindowSession').mockImplementationOnce(
          async (documentId, encoding, signal) => {
            const info = await origOpen(documentId, encoding, signal);
            await v1Gate;
            return info;
          },
        );

        const launch = createStudySyncStore(backend);
        const unregister = launch.getState().registerWorkspaceHost();
        try {
          await launch.getState().initialize();
          const v1Promise = launch.getState().content.openTextWindowSession!(docId, null);
          await Promise.resolve();

          // File is edited and confirmed in place -> doc is now v2 with a new hash.
          onDisk = new TextEncoder().encode(
            'Chapter 1\nVersion 2 updated bytes after relink confirmation!\n',
          );
          await launch.getState().relinkDocument(docId, true);
          const v2Hash = launch.getState().documents.find((d) => d.id === docId)!.fileHash;
          expect(v2Hash).not.toBe(v1Hash);

          // Now release the stale v1 window open: it must NOT overwrite v2's status hash.
          releaseV1Open();
          await v1Promise;
          expect(launch.getState().documentSourceStatuses[docId]?.currentFileHash).not.toBe(v1Hash);
        } finally {
          unregister();
        }
      }

      // 5. Index failure wakes waiting callers and falls back to retryable verification.
      {
        const backend = createMemoryBackend({
          largeTextThresholdBytes: 24,
          library: {
            '/lib/fail-probe.txt': new TextEncoder().encode(
              'Chapter 1\nExceeds 24-byte threshold for index failure test.\n',
            ),
          },
        });
        const setup = createStudySyncStore(backend);
        await setup.getState().initialize();
        await setup.getState().openDocument();
        const docId = setup.getState().activeDocumentId!;
        await backend.saveWorkspaceSession({
          openDocumentIds: [docId],
          activeDocumentId: docId,
          immersive: false,
        });

        vi.spyOn(backend, 'openTextWindowSession').mockRejectedValueOnce(
          new Error('index read failed'),
        );
        const verifySpy = vi
          .spyOn(backend, 'verifyDocumentSource')
          .mockRejectedValueOnce(new Error('transient verify error'));

        const launch = createStudySyncStore(backend);
        const unregister = launch.getState().registerWorkspaceHost();
        try {
          await launch.getState().initialize();
          const waitingVerify = launch.getState().verifyDocumentSource(docId);

          await expect(
            launch.getState().content.openTextWindowSession!(docId, null),
          ).rejects.toThrow('index read failed');
          await waitingVerify;

          await vi.waitFor(() => {
            expect(launch.getState().documentSourceVerifications[docId]).toEqual({
              phase: 'error',
              message: 'transient verify error',
            });
          });
          expect(verifySpy).toHaveBeenCalledTimes(1);

          // Retry recovers cleanly!
          const retried = await launch.getState().verifyDocumentSource(docId);
          expect(retried?.state).toBe('ok');
          expect(launch.getState().documentSourceVerifications[docId]?.phase).toBe('verified');
          expect(verifySpy).toHaveBeenCalledTimes(2);
        } finally {
          unregister();
        }
      }
    });

    it('coalesces reopenRecentDocument with restored TXT probes, small-TXT fallbacks, and index errors (#218)', async () => {
      // 1. Restored large TXT with pending probe: `reopenRecentDocument` before `<TxtViewer>`
      //    starts `openTextWindowSession` waits for the single indexing pass (0 verify calls).
      {
        const backend = createMemoryBackend({
          largeTextThresholdBytes: 24,
          library: {
            '/lib/recent-huge.txt': new TextEncoder().encode(
              'Chapter 1\nExceeds 24-byte threshold for recent reopen probe coordination.\n',
            ),
          },
        });
        const setup = createStudySyncStore(backend);
        await setup.getState().initialize();
        await setup.getState().openDocument();
        const docId = setup.getState().activeDocumentId!;
        await backend.saveWorkspaceSession({
          openDocumentIds: [docId],
          activeDocumentId: docId,
          immersive: false,
        });

        const verifySpy = vi.spyOn(backend, 'verifyDocumentSource');
        const launch = createStudySyncStore(backend);
        const unregister = launch.getState().registerWorkspaceHost();
        try {
          await launch.getState().initialize();

          const reopenPromise = launch.getState().reopenRecentDocument(docId);
          await Promise.resolve();
          await Promise.resolve();
          expect(verifySpy).not.toHaveBeenCalled();

          const info = await launch.getState().content.openTextWindowSession!(docId, null);
          expect(info).not.toBeNull();
          await reopenPromise;

          expect(launch.getState().activeDocumentId).toBe(docId);
          expect(launch.getState().documentSourceStatuses[docId]?.state).toBe('ok');
          expect(launch.getState().documentSourceVerifications[docId]?.phase).toBe('verified');
          expect(verifySpy).not.toHaveBeenCalled();
        } finally {
          unregister();
        }
      }

      // 2. Restored small TXT with pending probe: `reopenRecentDocument` and viewer
      //    small-TXT fallback coalesce onto a single `verifyDocumentSource` call.
      {
        const backend = createMemoryBackend({
          largeTextThresholdBytes: 1024,
          library: {
            '/lib/recent-small.txt': new TextEncoder().encode('small recent note'),
          },
        });
        const setup = createStudySyncStore(backend);
        await setup.getState().initialize();
        await setup.getState().openDocument();
        const docId = setup.getState().activeDocumentId!;
        await backend.saveWorkspaceSession({
          openDocumentIds: [docId],
          activeDocumentId: docId,
          immersive: false,
        });

        const verifySpy = vi.spyOn(backend, 'verifyDocumentSource');
        const launch = createStudySyncStore(backend);
        const unregister = launch.getState().registerWorkspaceHost();
        try {
          await launch.getState().initialize();

          const reopenPromise = launch.getState().reopenRecentDocument(docId);
          await Promise.resolve();
          expect(verifySpy).not.toHaveBeenCalled();

          const info = await launch.getState().content.openTextWindowSession!(docId, null);
          expect(info).toBeNull();
          await reopenPromise;

          expect(launch.getState().documentSourceStatuses[docId]?.state).toBe('ok');
          expect(launch.getState().documentSourceVerifications[docId]?.phase).toBe('verified');
          expect(verifySpy).toHaveBeenCalledTimes(1);
        } finally {
          unregister();
        }
      }

      // 3. Restored small TXT where the coalesced fallback verification fails:
      //    `reopenRecentDocument` surfaces the error, keeps the verification gate closed,
      //    and does not fire a second `verifyDocumentSource` call.
      {
        const backend = createMemoryBackend({
          largeTextThresholdBytes: 1024,
          library: {
            '/lib/recent-small-fail.txt': new TextEncoder().encode('small failing note'),
          },
        });
        const setup = createStudySyncStore(backend);
        await setup.getState().initialize();
        await setup.getState().openDocument();
        const docId = setup.getState().activeDocumentId!;
        await backend.saveWorkspaceSession({
          openDocumentIds: [docId],
          activeDocumentId: docId,
          immersive: false,
        });

        const verifySpy = vi
          .spyOn(backend, 'verifyDocumentSource')
          .mockRejectedValueOnce(new Error('disk verify failed'));
        const launch = createStudySyncStore(backend);
        const unregister = launch.getState().registerWorkspaceHost();
        try {
          await launch.getState().initialize();

          const reopenPromise = launch.getState().reopenRecentDocument(docId);
          await Promise.resolve();
          expect(verifySpy).not.toHaveBeenCalled();

          await expect(
            launch.getState().content.openTextWindowSession!(docId, null),
          ).rejects.toMatchObject({ code: 'stream_cancelled' });
          await reopenPromise;

          expect(launch.getState().error).toContain('disk verify failed');
          expect(launch.getState().documentSourceVerifications[docId]).toEqual({
            phase: 'error',
            message: 'disk verify failed',
          });
          expect(verifySpy).toHaveBeenCalledTimes(1);
        } finally {
          unregister();
        }
      }

      // 4. Restored large TXT replaced on disk before indexing: `openTextWindowSession`
      //    rejects with `source_changed`, and `reopenRecentDocument` joins the single
      //    triggered `verifyDocumentSource` call to surface `changed` recovery.
      {
        let onDisk = new TextEncoder().encode(
          'Chapter 1\nOriginal bytes exceeding 24-byte threshold before replacement.\n',
        );
        const backend = createMemoryBackend({
          largeTextThresholdBytes: 24,
          library: {
            '/lib/recent-changed.txt': async () => onDisk,
          },
        });
        const setup = createStudySyncStore(backend);
        await setup.getState().initialize();
        await setup.getState().openDocument();
        const docId = setup.getState().activeDocumentId!;
        await backend.saveWorkspaceSession({
          openDocumentIds: [docId],
          activeDocumentId: docId,
          immersive: false,
        });

        // Mutate the file on disk before relaunch.
        onDisk = new TextEncoder().encode(
          'Chapter 1\nReplaced bytes exceeding 24-byte threshold after launch.\n',
        );

        const verifySpy = vi.spyOn(backend, 'verifyDocumentSource');
        const launch = createStudySyncStore(backend);
        const unregister = launch.getState().registerWorkspaceHost();
        try {
          await launch.getState().initialize();

          const reopenPromise = launch.getState().reopenRecentDocument(docId);
          await Promise.resolve();
          expect(verifySpy).not.toHaveBeenCalled();

          await expect(
            launch.getState().content.openTextWindowSession!(docId, null),
          ).rejects.toMatchObject({ code: 'source_changed' });
          await reopenPromise;

          expect(launch.getState().documentSourceStatuses[docId]?.state).toBe('changed');
          expect(launch.getState().documentSourceVerifications[docId]?.phase).toBe('verified');
          expect(verifySpy).toHaveBeenCalledTimes(1);
        } finally {
          unregister();
        }
      }
    });

    it('keeps newer Changed verification intact across both completion orders with reopenRecentDocument (#218)', async () => {
      // 1. Reused restored-TXT index result, `Changed` returns BEFORE `reopenRecentDocument` commits:
      //    late `touchDocumentOpened` commit updates Recent metadata without overwriting `Changed` with `Ok`.
      {
        let onDisk = new TextEncoder().encode(
          'Chapter 1\nOriginal bytes exceeding 24-byte threshold for recent race 1.\n',
        );
        const backend = createMemoryBackend({
          largeTextThresholdBytes: 24,
          library: {
            '/lib/recent-race-changed-first.txt': async () => onDisk,
          },
        });
        const setup = createStudySyncStore(backend);
        await setup.getState().initialize();
        await setup.getState().openDocument();
        const docId = setup.getState().activeDocumentId!;
        await backend.saveWorkspaceSession({
          openDocumentIds: [docId],
          activeDocumentId: docId,
          immersive: false,
        });

        const origTouch = backend.touchDocumentOpened.bind(backend);
        let releaseTouch!: () => void;
        const touchGate = new Promise<void>((resolve) => {
          releaseTouch = resolve;
        });
        const updatedOpenedAt = '2099-01-02T03:04:05.000Z';
        vi.spyOn(backend, 'touchDocumentOpened').mockImplementationOnce(async (id) => {
          const touched = await origTouch(id);
          await touchGate;
          return { ...touched, lastOpenedAt: updatedOpenedAt };
        });

        const launch = createStudySyncStore(backend);
        const unregister = launch.getState().registerWorkspaceHost();
        try {
          await launch.getState().initialize();

          const reopenPromise = launch.getState().reopenRecentDocument(docId);
          await Promise.resolve();

          // Windowed TXT finishes indexing -> settles probe with `Ok`, while `touchDocumentOpened` stays pending.
          const info = await launch.getState().content.openTextWindowSession!(docId, null);
          expect(info).not.toBeNull();

          // File changes on disk and a newer verification returns `Changed` BEFORE `reopenRecentDocument` commits.
          onDisk = new TextEncoder().encode(
            'Chapter 1\nModified bytes exceeding 24-byte threshold after indexing!\n',
          );
          const changedStatus = await launch.getState().verifyDocumentSource(docId);
          expect(changedStatus?.state).toBe('changed');
          expect(launch.getState().documentSourceStatuses[docId]?.state).toBe('changed');

          // Now release `touchDocumentOpened` so `reopenRecentDocument` commits.
          releaseTouch();
          await reopenPromise;

          expect(launch.getState().documentSourceStatuses[docId]?.state).toBe('changed');
          expect(launch.getState().documentSourceVerifications[docId]?.phase).toBe('verified');
          expect(launch.getState().documents.find((doc) => doc.id === docId)?.lastOpenedAt).toBe(
            updatedOpenedAt,
          );
        } finally {
          unregister();
        }
      }

      // 2. Reused restored-TXT index result, `reopenRecentDocument` commits BEFORE `Changed` returns:
      //    Recent metadata commits without advancing `sourceVerifySeqs`, so the in-flight `Changed` is NOT dropped.
      {
        let onDisk = new TextEncoder().encode(
          'Chapter 1\nOriginal bytes exceeding 24-byte threshold for recent race 2.\n',
        );
        const backend = createMemoryBackend({
          largeTextThresholdBytes: 24,
          library: {
            '/lib/recent-race-recent-first.txt': async () => onDisk,
          },
        });
        const setup = createStudySyncStore(backend);
        await setup.getState().initialize();
        await setup.getState().openDocument();
        const docId = setup.getState().activeDocumentId!;
        await backend.saveWorkspaceSession({
          openDocumentIds: [docId],
          activeDocumentId: docId,
          immersive: false,
        });

        const origTouch = backend.touchDocumentOpened.bind(backend);
        let releaseTouch!: () => void;
        const touchGate = new Promise<void>((resolve) => {
          releaseTouch = resolve;
        });
        const updatedOpenedAt = '2099-02-03T04:05:06.000Z';
        vi.spyOn(backend, 'touchDocumentOpened').mockImplementationOnce(async (id) => {
          const touched = await origTouch(id);
          await touchGate;
          return { ...touched, lastOpenedAt: updatedOpenedAt };
        });

        const origVerify = backend.verifyDocumentSource.bind(backend);
        let releaseChangedVerify!: () => void;
        const changedVerifyGate = new Promise<void>((resolve) => {
          releaseChangedVerify = resolve;
        });
        let changedVerifyEntered!: () => void;
        const changedVerifyStarted = new Promise<void>((resolve) => {
          changedVerifyEntered = resolve;
        });
        vi.spyOn(backend, 'verifyDocumentSource').mockImplementationOnce(async (id) => {
          changedVerifyEntered();
          await changedVerifyGate;
          return origVerify(id);
        });

        const launch = createStudySyncStore(backend);
        const unregister = launch.getState().registerWorkspaceHost();
        try {
          await launch.getState().initialize();

          const reopenPromise = launch.getState().reopenRecentDocument(docId);
          await Promise.resolve();

          // Windowed TXT finishes indexing -> settles probe with `Ok`, while `touchDocumentOpened` stays pending.
          const info = await launch.getState().content.openTextWindowSession!(docId, null);
          expect(info).not.toBeNull();

          // File changes on disk and a newer verification starts (in-flight, not yet resolved).
          onDisk = new TextEncoder().encode(
            'Chapter 1\nModified bytes exceeding 24-byte threshold while recent commits!\n',
          );
          const changedPromise = launch.getState().verifyDocumentSource(docId);
          await changedVerifyStarted;

          // `reopenRecentDocument` commits FIRST while `Changed` is still in flight.
          releaseTouch();
          await reopenPromise;
          expect(launch.getState().documents.find((doc) => doc.id === docId)?.lastOpenedAt).toBe(
            updatedOpenedAt,
          );

          // Now `Changed` resolves — it MUST NOT be discarded as stale.
          releaseChangedVerify();
          const changedStatus = await changedPromise;
          expect(changedStatus?.state).toBe('changed');
          expect(launch.getState().documentSourceStatuses[docId]?.state).toBe('changed');
          expect(launch.getState().documentSourceVerifications[docId]?.phase).toBe('verified');
          expect(launch.getState().documents.find((doc) => doc.id === docId)?.lastOpenedAt).toBe(
            updatedOpenedAt,
          );
        } finally {
          unregister();
        }
      }

      // 3. Fresh-verify `reopenRecentDocument` (closed tab) also preserves newer `Changed`
      //    in both orders without clobbering status or dropping an in-flight `Changed`.
      for (const order of ['changed-first', 'recent-first'] as const) {
        let onDisk = new TextEncoder().encode('original closed tab content');
        const backend = createMemoryBackend({
          library: {
            [`/lib/recent-fresh-${order}.txt`]: async () => onDisk,
          },
        });
        const store = createStudySyncStore(backend);
        await store.getState().initialize();
        await store.getState().openDocument();
        const docId = store.getState().activeDocumentId!;
        store.getState().closeDocument(docId);

        const origTouch = backend.touchDocumentOpened.bind(backend);
        let releaseTouch!: () => void;
        const touchGate = new Promise<void>((resolve) => {
          releaseTouch = resolve;
        });
        const updatedOpenedAt = `2099-03-04T05:06:${order === 'changed-first' ? '07' : '08'}.000Z`;
        vi.spyOn(backend, 'touchDocumentOpened').mockImplementationOnce(async (id) => {
          const touched = await origTouch(id);
          await touchGate;
          return { ...touched, lastOpenedAt: updatedOpenedAt };
        });

        const origVerify = backend.verifyDocumentSource.bind(backend);
        let firstVerifyDone!: () => void;
        const firstVerifyFinished = new Promise<void>((resolve) => {
          firstVerifyDone = resolve;
        });
        let releaseSecondVerify!: () => void;
        const secondVerifyGate = new Promise<void>((resolve) => {
          releaseSecondVerify = resolve;
        });
        let secondVerifyEntered!: () => void;
        const secondVerifyStarted = new Promise<void>((resolve) => {
          secondVerifyEntered = resolve;
        });
        let verifyCallCount = 0;
        vi.spyOn(backend, 'verifyDocumentSource').mockImplementation(async (id) => {
          verifyCallCount += 1;
          if (verifyCallCount === 1) {
            const status = await origVerify(id);
            firstVerifyDone();
            return status;
          }
          secondVerifyEntered();
          if (order === 'recent-first') {
            await secondVerifyGate;
          }
          return origVerify(id);
        });

        const reopenPromise = store.getState().reopenRecentDocument(docId);
        await firstVerifyFinished;

        onDisk = new TextEncoder().encode('modified closed tab content');
        const changedPromise = store.getState().verifyDocumentSource(docId);
        await secondVerifyStarted;

        if (order === 'changed-first') {
          expect((await changedPromise)?.state).toBe('changed');
          releaseTouch();
          await reopenPromise;
        } else {
          releaseTouch();
          await reopenPromise;
          releaseSecondVerify();
          expect((await changedPromise)?.state).toBe('changed');
        }

        expect(store.getState().documentSourceStatuses[docId]?.state).toBe('changed');
        expect(store.getState().documents.find((doc) => doc.id === docId)?.lastOpenedAt).toBe(
          updatedOpenedAt,
        );
      }
    });
  });

  describe('openAsNewDocument (#234)', () => {
    it('detaches the old document, replaces its recovery tab with the new document, preserves old records in Recent, and routes later opens/edits to the new document', async () => {
      const bytesA = new TextEncoder().encode('%PDF-1.4\nPaper A original');
      const bytesB = new TextEncoder().encode('%PDF-1.4\nPaper B different file');
      const bytesBV2 = new TextEncoder().encode('%PDF-1.4\nPaper B edited in place');
      const customBackend = createMemoryBackend({
        library: {
          '/archive/paper-a.pdf': bytesA,
        },
      });
      const customStore = createStudySyncStore(customBackend);
      await customStore.getState().initialize();

      // Drop Paper A as `paper.pdf` and create a highlight/card + bookmark on it.
      await customStore
        .getState()
        .dropFiles([new File([bytesA], 'paper.pdf', { type: 'application/pdf' })]);
      const docAId = customStore.getState().activeDocumentId!;
      customStore.getState().setSelection({
        documentId: docAId,
        anchor: pdfAnchor as ReaderSelection['anchor'],
        text: 'Paper A quote',
        imagePng: null,
      });
      await customStore.getState().excerptSelection();
      await customStore
        .getState()
        .addBookmark(docAId, pdfAnchor as ReaderSelection['anchor'], 'Page 1');

      // Drop unrelated Paper B under the same filename `paper.pdf`:
      // opens `docAId` in `changed` recovery state.
      await customStore
        .getState()
        .dropFiles([new File([bytesB], 'paper.pdf', { type: 'application/pdf' })]);
      expect(customStore.getState().activeDocumentId).toBe(docAId);
      expect(customStore.getState().documentSourceStatuses[docAId]?.state).toBe('changed');

      // Open as a new document: tab switches to `docBId`, `docAId` stays in Recent as `missing`
      // with its highlight, bookmark, and card completely untouched.
      const result = await customStore.getState().openAsNewDocument(docAId);
      expect(result).not.toBeNull();
      const docBId = result!.document.id;
      expect(docBId).not.toBe(docAId);
      expect(customStore.getState().openDocumentIds).toEqual([docBId]);
      expect(customStore.getState().activeDocumentId).toBe(docBId);
      expect(customStore.getState().documentSourceStatuses[docBId]?.state).toBe('ok');
      expect(customStore.getState().documentSourceStatuses[docAId]?.state).toBe('missing');
      expect(
        customStore.getState().documents.find((d) => d.id === docAId)?.pathDetachedAt,
      ).toBeTruthy();

      expect(
        customStore.getState().annotations.filter((a) => a.documentId === docAId),
      ).toHaveLength(1);
      expect(
        customStore.getState().annotations.filter((a) => a.documentId === docBId),
      ).toHaveLength(0);
      expect(customStore.getState().bookmarks.filter((b) => b.documentId === docAId)).toHaveLength(
        1,
      );
      expect(customStore.getState().bookmarks.filter((b) => b.documentId === docBId)).toHaveLength(
        0,
      );
      expect(customStore.getState().cards).toHaveLength(1);

      // Dropping `paper.pdf` again (unchanged, then edited) resolves to `docBId`, not `docAId`.
      await customStore
        .getState()
        .dropFiles([new File([bytesB], 'paper.pdf', { type: 'application/pdf' })]);
      expect(customStore.getState().activeDocumentId).toBe(docBId);
      expect(customStore.getState().documentSourceStatuses[docBId]?.state).toBe('ok');

      await customStore
        .getState()
        .dropFiles([new File([bytesBV2], 'paper.pdf', { type: 'application/pdf' })]);
      expect(customStore.getState().activeDocumentId).toBe(docBId);
      expect(customStore.getState().documentSourceStatuses[docBId]?.state).toBe('changed');

      // Reopening `docAId` from Recent shows `missing`, and relinking to `/archive/paper-a.pdf` restores `ok`.
      await customStore.getState().reopenRecentDocument(docAId);
      expect(customStore.getState().activeDocumentId).toBe(docAId);
      expect(customStore.getState().documentSourceStatuses[docAId]?.state).toBe('missing');

      const relinked = await customStore.getState().relinkDocument(docAId, false);
      expect(relinked?.document.id).toBe(docAId);
      expect(relinked?.document.pathDetachedAt).toBeNull();
      expect(customStore.getState().documentSourceStatuses[docAId]?.state).toBe('ok');
    });

    it('re-verifies silently and clears busy state when openAsNewDocument fails', async () => {
      const customBackend = createMemoryBackend({
        library: { '/docs/sample.txt': new TextEncoder().encode('original text') },
      });
      const customStore = createStudySyncStore(customBackend);
      await customStore.getState().initialize();
      await customStore.getState().openDocument();
      const docId = customStore.getState().activeDocumentId!;
      const verifySpy = vi.spyOn(customBackend, 'verifyDocumentSource');

      // File matches original bytes -> backend rejects `openAsNewDocument`, store surfaces error and re-verifies.
      const res = await customStore.getState().openAsNewDocument(docId);
      expect(res).toBeNull();
      expect(customStore.getState().relinkingDocumentIds[docId]).toBeUndefined();
      expect(customStore.getState().error).toContain('matches this document again');
      expect(verifySpy).toHaveBeenCalledWith(docId);
    });

    it('syncs displaced document detached/missing state in the store when a detached document reclaims an occupied path (#234)', async () => {
      const bytesA = new TextEncoder().encode('%PDF-1.4\nPaper A original');
      const bytesAEdited = new TextEncoder().encode('%PDF-1.4\nPaper A edited');
      const bytesB = new TextEncoder().encode('%PDF-1.4\nPaper B unrelated');
      const customBackend = createMemoryBackend();
      const customStore = createStudySyncStore(customBackend);
      await customStore.getState().initialize();

      // Drop A, drop B, open B as new, add bookmark on B.
      await customStore
        .getState()
        .dropFiles([new File([bytesA], 'paper.pdf', { type: 'application/pdf' })]);
      const docAId = customStore.getState().activeDocumentId!;
      await customStore
        .getState()
        .dropFiles([new File([bytesB], 'paper.pdf', { type: 'application/pdf' })]);
      const openedB = await customStore.getState().openAsNewDocument(docAId);
      const docBId = openedB!.document.id;
      await customStore
        .getState()
        .addBookmark(docBId, pdfAnchor as ReaderSelection['anchor'], 'B bookmark');

      // Restore A's original bytes at `paper.pdf` and drop -> store immediately syncs B as detached & missing.
      await customStore
        .getState()
        .dropFiles([new File([bytesA], 'paper.pdf', { type: 'application/pdf' })]);
      expect(customStore.getState().activeDocumentId).toBe(docAId);
      expect(customStore.getState().documentSourceStatuses[docAId]?.state).toBe('ok');
      expect(
        customStore.getState().documents.find((d) => d.id === docAId)?.pathDetachedAt,
      ).toBeNull();
      expect(
        customStore.getState().documents.find((d) => d.id === docBId)?.pathDetachedAt,
      ).toBeTruthy();
      expect(customStore.getState().documentSourceStatuses[docBId]?.state).toBe('missing');

      // Subsequent edit at `paper.pdf` resolves to A (not B), and B's bookmark stays on B.
      await customStore
        .getState()
        .dropFiles([new File([bytesAEdited], 'paper.pdf', { type: 'application/pdf' })]);
      expect(customStore.getState().activeDocumentId).toBe(docAId);
      expect(customStore.getState().documentSourceStatuses[docAId]?.state).toBe('changed');
      expect(customStore.getState().bookmarks.filter((b) => b.documentId === docBId)).toHaveLength(
        1,
      );
    });

    it('never regresses a newly recovered document back to missing when an earlier listDocuments snapshot resolves late across open, drop, native-drop, and relink (#234)', async () => {
      const bytesA = new TextEncoder().encode('%PDF-1.4\nPaper A original');
      const bytesB = new TextEncoder().encode('%PDF-1.4\nPaper B unrelated');

      for (const trigger of ['open', 'drop', 'native-drop', 'relink'] as const) {
        let onDiskPaperBytes = bytesA;
        let nativeDropListener: ((event: FileDropEvent) => void) | null = null;
        const baseBackend = createMemoryBackend({
          library: {
            '/docs/paper.pdf': async () => onDiskPaperBytes,
          },
        });
        const customBackend: StudyBackend =
          trigger === 'native-drop'
            ? {
                ...baseBackend,
                onFileDrop(listener) {
                  nativeDropListener = listener;
                  return () => {
                    nativeDropListener = null;
                  };
                },
              }
            : baseBackend;

        const customStore = createStudySyncStore(customBackend);
        await customStore.getState().initialize();

        let docAId: string;
        let originalPath: string;
        if (trigger === 'drop') {
          await customStore
            .getState()
            .dropFiles([new File([bytesA], 'paper.pdf', { type: 'application/pdf' })]);
          docAId = customStore.getState().activeDocumentId!;
          originalPath = customStore.getState().documents.find((d) => d.id === docAId)!.filePath;
          await customStore
            .getState()
            .dropFiles([new File([bytesB], 'paper.pdf', { type: 'application/pdf' })]);
        } else {
          await customStore.getState().openDocument();
          docAId = customStore.getState().activeDocumentId!;
          originalPath = customStore.getState().documents.find((d) => d.id === docAId)!.filePath;
          onDiskPaperBytes = bytesB;
          await customStore.getState().openDocument();
        }
        const openedB = await customStore.getState().openAsNewDocument(docAId);
        const docBId = openedB!.document.id;

        // Restore A's original bytes at `originalPath`.
        onDiskPaperBytes = bytesA;

        // Intercept the supplementary `listDocuments()` call so it captures the stale snapshot
        // (where B is detached) and pauses until AFTER B has been recovered at a new path.
        const origListDocuments = customBackend.listDocuments.bind(customBackend);
        let markListStarted!: () => void;
        const listStarted = new Promise<void>((resolve) => {
          markListStarted = resolve;
        });
        let releaseStaleList!: () => void;
        const staleListGate = new Promise<void>((resolve) => {
          releaseStaleList = resolve;
        });
        vi.spyOn(customBackend, 'listDocuments').mockImplementationOnce(async () => {
          const staleSnapshot = await origListDocuments();
          expect(staleSnapshot.find((d) => d.id === docBId)?.pathDetachedAt).toBeTruthy();
          markListStarted();
          await staleListGate;
          return staleSnapshot;
        });

        let reclaimPromise: Promise<unknown>;
        if (trigger === 'open') {
          reclaimPromise = customStore.getState().openDocument();
        } else if (trigger === 'drop') {
          reclaimPromise = customStore
            .getState()
            .dropFiles([new File([bytesA], 'paper.pdf', { type: 'application/pdf' })]);
        } else if (trigger === 'native-drop') {
          // Simulate Rust registering A on native drop (which reclaims `/docs/paper.pdf`
          // and detaches B in the backend) and emitting the native drop event.
          const registeredA = (await baseBackend.pickDocument())!.document;
          expect(registeredA.id).toBe(docAId);
          expect(registeredA.pathDetachedAt).toBeNull();
          nativeDropListener!({
            type: 'drop',
            documents: [registeredA],
            errors: [],
            batchSeq: 1,
          });
          reclaimPromise = Promise.resolve();
        } else {
          // Relink detached A back to `/docs/paper.pdf`.
          reclaimPromise = customStore.getState().relinkDocument(docAId, false);
        }

        await listStarted;

        // While the stale `listDocuments()` is still paused, recover B at a brand-new path.
        await customStore
          .getState()
          .dropFiles([new File([bytesB], 'paper-b-recovered.pdf', { type: 'application/pdf' })]);
        const newPathB = '/dropped/paper-b-recovered.pdf';

        // Confirm BOTH backend and store show B recovered at `newPathB` with `ok`.
        const backendDocsBeforeRelease = await origListDocuments();
        const backendBBefore = backendDocsBeforeRelease.find((d) => d.id === docBId)!;
        expect(backendBBefore.filePath).toBe(newPathB);
        expect(backendBBefore.pathDetachedAt).toBeNull();
        expect(customStore.getState().documents.find((d) => d.id === docBId)?.filePath).toBe(
          newPathB,
        );
        expect(
          customStore.getState().documents.find((d) => d.id === docBId)?.pathDetachedAt,
        ).toBeNull();
        expect(customStore.getState().documentSourceStatuses[docBId]?.state).toBe('ok');

        // Release the stale `listDocuments()` snapshot and let the first operation finish.
        releaseStaleList();
        await reclaimPromise;
        // Flush any microtasks for native-drop async handler.
        await new Promise((resolve) => setTimeout(resolve, 0));

        // Assert A still claims `originalPath` (ok) AND B still binds `newPathB` (ok, NOT missing!).
        const finalA = customStore.getState().documents.find((d) => d.id === docAId)!;
        const finalB = customStore.getState().documents.find((d) => d.id === docBId)!;
        expect(finalA.filePath).toBe(originalPath);
        expect(finalA.pathDetachedAt).toBeNull();
        expect(customStore.getState().documentSourceStatuses[docAId]?.state).toBe('ok');

        expect(finalB.filePath).toBe(newPathB);
        expect(finalB.pathDetachedAt).toBeNull();
        expect(customStore.getState().documentSourceStatuses[docBId]?.state).toBe('ok');
      }
    });

    it('still commits the opened/relinked document and gates displaced tabs when supplementary listDocuments fails, then reconciles on resync (#234)', async () => {
      const bytesA = new TextEncoder().encode('%PDF-1.4\nPaper A original');
      const bytesB = new TextEncoder().encode('%PDF-1.4\nPaper B unrelated');

      for (const trigger of ['open', 'drop', 'relink'] as const) {
        let onDiskPaperBytes = bytesA;
        const customBackend = createMemoryBackend({
          library: {
            '/docs/paper.pdf': async () => onDiskPaperBytes,
          },
        });
        const customStore = createStudySyncStore(customBackend);
        await customStore.getState().initialize();

        let docAId: string;
        if (trigger === 'drop') {
          await customStore
            .getState()
            .dropFiles([new File([bytesA], 'paper.pdf', { type: 'application/pdf' })]);
          docAId = customStore.getState().activeDocumentId!;
          await customStore
            .getState()
            .dropFiles([new File([bytesB], 'paper.pdf', { type: 'application/pdf' })]);
        } else {
          await customStore.getState().openDocument();
          docAId = customStore.getState().activeDocumentId!;
          onDiskPaperBytes = bytesB;
          await customStore.getState().openDocument();
        }
        const openedB = await customStore.getState().openAsNewDocument(docAId);
        const docBId = openedB!.document.id;
        expect(customStore.getState().activeDocumentId).toBe(docBId);
        expect(customStore.getState().documentSourceStatuses[docBId]?.state).toBe('ok');

        // Restore A's original bytes and inject a one-time `listDocuments()` failure.
        onDiskPaperBytes = bytesA;
        vi.spyOn(customBackend, 'listDocuments').mockRejectedValueOnce(
          new Error('transient listDocuments failure'),
        );

        if (trigger === 'open') {
          await customStore.getState().openDocument();
        } else if (trigger === 'drop') {
          await customStore
            .getState()
            .dropFiles([new File([bytesA], 'paper.pdf', { type: 'application/pdf' })]);
        } else {
          await customStore.getState().reopenRecentDocument(docAId);
          const relinked = await customStore.getState().relinkDocument(docAId, false);
          expect(relinked?.document.id).toBe(docAId);
        }

        // 1. A MUST still be opened and active (`ok`, attached), never dropped by listDocuments failure.
        expect(customStore.getState().activeDocumentId).toBe(docAId);
        expect(
          customStore.getState().documents.find((d) => d.id === docAId)?.pathDetachedAt,
        ).toBeNull();
        expect(customStore.getState().documentSourceStatuses[docAId]?.state).toBe('ok');

        // 2. B MUST be temporarily blocked from reading the old path (no longer `ok`, gated by verification error).
        expect(customStore.getState().documentSourceStatuses[docBId]).toBeUndefined();
        expect(customStore.getState().documentSourceVerifications[docBId]).toMatchObject({
          phase: 'error',
          message: expect.stringContaining('transient listDocuments failure'),
        });

        // 3. Once `listDocuments()` recovers and resync runs (e.g. via verifyDocumentSource / Retry),
        //    UI and backend converge cleanly: B is detached & missing, A remains attached & ok.
        const verifiedB = await customStore.getState().verifyDocumentSource(docBId);
        expect(verifiedB?.state).toBe('missing');
        expect(
          customStore.getState().documents.find((d) => d.id === docBId)?.pathDetachedAt,
        ).toBeTruthy();
        expect(customStore.getState().documentSourceStatuses[docBId]?.state).toBe('missing');
        expect(customStore.getState().documentSourceVerifications[docBId]).toEqual({
          phase: 'verified',
        });
        expect(customStore.getState().documentSourceStatuses[docAId]?.state).toBe('ok');
      }
    });

    it('blocks displaced document content loads while supplementary listDocuments is paused, for both subsequent success and failure (#234)', async () => {
      const bytesA = new TextEncoder().encode('%PDF-1.4\nPaper A secret original');
      const bytesB = new TextEncoder().encode('%PDF-1.4\nPaper B unrelated');

      for (const trigger of ['open', 'drop', 'relink'] as const) {
        for (const outcome of ['succeed', 'fail'] as const) {
          let onDiskPaperBytes = bytesA;
          const customBackend = createMemoryBackend({
            library: {
              '/docs/paper.pdf': async () => onDiskPaperBytes,
            },
          });
          const customStore = createStudySyncStore(customBackend);
          await customStore.getState().initialize();

          let docAId: string;
          if (trigger === 'drop') {
            await customStore
              .getState()
              .dropFiles([new File([bytesA], 'paper.pdf', { type: 'application/pdf' })]);
            docAId = customStore.getState().activeDocumentId!;
            await customStore
              .getState()
              .dropFiles([new File([bytesB], 'paper.pdf', { type: 'application/pdf' })]);
          } else {
            await customStore.getState().openDocument();
            docAId = customStore.getState().activeDocumentId!;
            onDiskPaperBytes = bytesB;
            await customStore.getState().openDocument();
          }
          const openedB = await customStore.getState().openAsNewDocument(docAId);
          const docBId = openedB!.document.id;
          // Capture B's pre-reclaim record (pathDetachedAt === null) before A reclaims the path.
          const staleDocB = { ...customStore.getState().documents.find((d) => d.id === docBId)! };
          expect(staleDocB.pathDetachedAt).toBeNull();

          // Restore A's bytes and pause `listDocuments()`.
          onDiskPaperBytes = bytesA;
          const origList = customBackend.listDocuments.bind(customBackend);
          let markListEntered!: () => void;
          const listEntered = new Promise<void>((resolve) => {
            markListEntered = resolve;
          });
          let resolveListGate!: () => void;
          let rejectListGate!: (err: Error) => void;
          const listGate = new Promise<void>((resolve, reject) => {
            resolveListGate = resolve;
            rejectListGate = reject;
          });
          vi.spyOn(customBackend, 'listDocuments').mockImplementationOnce(async () => {
            markListEntered();
            await listGate;
            return origList();
          });

          let reclaimPromise: Promise<unknown>;
          if (trigger === 'open') {
            reclaimPromise = customStore.getState().openDocument();
          } else if (trigger === 'drop') {
            reclaimPromise = customStore
              .getState()
              .dropFiles([new File([bytesA], 'paper.pdf', { type: 'application/pdf' })]);
          } else {
            await customStore.getState().reopenRecentDocument(docAId);
            reclaimPromise = customStore.getState().relinkDocument(docAId, false);
          }

          await listEntered;

          // BEFORE `listDocuments()` returns:
          // - A is already open & ok
          // - B is ALREADY gated (`pending`) and CANNOT load content through `store.content` OR `backend`!
          expect(customStore.getState().activeDocumentId).toBe(docAId);
          expect(customStore.getState().documentSourceStatuses[docAId]?.state).toBe('ok');
          expect(customStore.getState().documentSourceStatuses[docBId]).toBeUndefined();
          expect(customStore.getState().documentSourceVerifications[docBId]).toEqual({
            phase: 'pending',
            allowWindowedTxtBootstrap: false,
          });
          await expect(
            customStore.getState().content.loadDocumentSource(staleDocB),
          ).rejects.toMatchObject({ code: 'stream_cancelled' });
          await expect(
            customStore.getState().content.readTextStream(docBId, null, () => undefined),
          ).rejects.toMatchObject({ code: 'stream_cancelled' });
          await expect(customBackend.loadDocumentSource(staleDocB)).rejects.toMatchObject({
            code: 'io',
          });

          if (outcome === 'succeed') {
            resolveListGate();
            await reclaimPromise;
            expect(
              customStore.getState().documents.find((d) => d.id === docBId)?.pathDetachedAt,
            ).toBeTruthy();
            expect(customStore.getState().documentSourceStatuses[docBId]?.state).toBe('missing');
            expect(customStore.getState().documentSourceVerifications[docBId]).toEqual({
              phase: 'verified',
            });
            await expect(customBackend.loadDocumentSource(staleDocB)).rejects.toMatchObject({
              code: 'io',
            });
          } else {
            rejectListGate(new Error('list failed after pause'));
            await reclaimPromise;
            expect(customStore.getState().activeDocumentId).toBe(docAId);
            expect(customStore.getState().documentSourceStatuses[docAId]?.state).toBe('ok');
            expect(customStore.getState().documentSourceStatuses[docBId]).toBeUndefined();
            expect(customStore.getState().documentSourceVerifications[docBId]).toMatchObject({
              phase: 'error',
              message: expect.stringContaining('list failed after pause'),
            });
            await expect(
              customStore.getState().content.loadDocumentSource(staleDocB),
            ).rejects.toMatchObject({ code: 'stream_cancelled' });

            // Resync recovers cleanly to `missing` + `pathDetachedAt`.
            const verifiedB = await customStore.getState().verifyDocumentSource(docBId);
            expect(verifiedB?.state).toBe('missing');
            expect(
              customStore.getState().documents.find((d) => d.id === docBId)?.pathDetachedAt,
            ).toBeTruthy();
            expect(customStore.getState().documentSourceStatuses[docBId]?.state).toBe('missing');
            expect(customStore.getState().documentSourceVerifications[docBId]).toEqual({
              phase: 'verified',
            });
          }
        }
      }
    });

    it('keeps a moved document on its new path and status when a delayed native drop carrying the old path hits a listDocuments failure (#234)', async () => {
      const bytesOriginal = new TextEncoder().encode('%PDF-1.4\nMoved document bytes');
      const bytesDifferentAtOldPath = new TextEncoder().encode('%PDF-1.4\nUnrelated file at paper');
      let onDiskOldPathBytes = bytesOriginal;
      let nativeDropListener: ((event: FileDropEvent) => void) | null = null;

      const baseBackend = createMemoryBackend({
        library: {
          '/docs/paper.pdf': async () => onDiskOldPathBytes,
          '/docs/moved.pdf': bytesOriginal,
        },
      });
      const customBackend: StudyBackend = {
        ...baseBackend,
        onFileDrop(listener) {
          nativeDropListener = listener;
          return () => {
            nativeDropListener = null;
          };
        },
      };
      const customStore = createStudySyncStore(customBackend);
      await customStore.getState().initialize();

      // 1. Open document at `/docs/paper.pdf` and capture the stale event payload from before the move.
      await customStore.getState().openDocument();
      const docId = customStore.getState().activeDocumentId!;
      const stalePreMovePayload = {
        ...customStore.getState().documents.find((d) => d.id === docId)!,
      };
      expect(stalePreMovePayload.filePath).toBe('/docs/paper.pdf');

      // 2. Move the file to `/docs/moved.pdf`, replace `/docs/paper.pdf` with unrelated bytes,
      //    and open `/docs/moved.pdf` so BOTH backend and UI point at `/docs/moved.pdf` (`ok`).
      onDiskOldPathBytes = bytesDifferentAtOldPath;
      await customStore.getState().openDocument();
      expect(customStore.getState().documents.find((d) => d.id === docId)?.filePath).toBe(
        '/docs/moved.pdf',
      );
      expect(customStore.getState().documentSourceStatuses[docId]?.state).toBe('ok');

      // 3. Inject a one-time `listDocuments()` failure and deliver the delayed native drop
      //    event carrying the stale `/docs/paper.pdf` payload + a drop error entry.
      vi.spyOn(customBackend, 'listDocuments').mockRejectedValueOnce(
        new Error('transient native drop list failure'),
      );
      nativeDropListener!({
        type: 'drop',
        documents: [stalePreMovePayload],
        errors: [
          {
            fileName: 'unsupported.docx',
            code: 'unsupported_format',
            message: 'unsupported format',
          },
        ],
        batchSeq: 1,
      });
      await new Promise((resolve) => setTimeout(resolve, 0));

      // 4. UI MUST stay on `/docs/moved.pdf` with `ok` status (NEVER regress to `/docs/paper.pdf`),
      //    while drop feedback is still recorded independently.
      expect(customStore.getState().documents.find((d) => d.id === docId)?.filePath).toBe(
        '/docs/moved.pdf',
      );
      expect(customStore.getState().documentSourceStatuses[docId]?.state).toBe('ok');
      expect(customStore.getState().dropFeedback?.message).toContain('unsupported.docx');
      expect(customStore.getState().error).toContain('transient native drop list failure');

      // 5. Backend also still points at `/docs/moved.pdf` and subsequent verify stays `ok` on `/docs/moved.pdf`.
      const backendDoc = (await customBackend.listDocuments()).find((d) => d.id === docId)!;
      expect(backendDoc.filePath).toBe('/docs/moved.pdf');
      const verified = await customStore.getState().verifyDocumentSource(docId);
      expect(verified?.state).toBe('ok');
      expect(customStore.getState().documents.find((d) => d.id === docId)?.filePath).toBe(
        '/docs/moved.pdf',
      );
    });

    it('blocks displaced document content backend calls during BOTH paused source verification and paused listDocuments (#234)', async () => {
      const bytesA = new TextEncoder().encode('%PDF-1.4\nOriginal paper A bytes');
      const bytesB = new TextEncoder().encode('%PDF-1.4\nDifferent paper B bytes');

      for (const trigger of ['open', 'drop', 'native-drop', 'relink'] as const) {
        let onDiskBytes = bytesA;
        let nativeDropListener: ((event: FileDropEvent) => void) | null = null;
        const loadDocumentSourceSpy = vi.fn(async (document: StudyDocument) => ({
          kind: 'url' as const,
          url: `asset://${document.filePath}`,
        }));

        const baseBackend = createMemoryBackend({
          library:
            trigger === 'drop'
              ? { '/dropped/paper.pdf': async () => onDiskBytes }
              : { '/docs/paper.pdf': async () => onDiskBytes },
        });
        const customBackend: StudyBackend = {
          ...baseBackend,
          loadDocumentSource: loadDocumentSourceSpy,
          onFileDrop(listener) {
            nativeDropListener = listener;
            return () => {
              nativeDropListener = null;
            };
          },
        };
        const readTextStreamSpy = vi.spyOn(customBackend, 'readTextStream');
        const customStore = createStudySyncStore(customBackend);
        await customStore.getState().initialize();

        // 1. Open A, replace with B, and open B as a new document (A detached, B active).
        let docAId: string;
        if (trigger === 'drop') {
          await customStore
            .getState()
            .dropFiles([new File([bytesA], 'paper.pdf', { type: 'application/pdf' })]);
          docAId = customStore.getState().activeDocumentId!;
          await customStore
            .getState()
            .dropFiles([new File([bytesB], 'paper.pdf', { type: 'application/pdf' })]);
        } else {
          await customStore.getState().openDocument();
          docAId = customStore.getState().activeDocumentId!;
          onDiskBytes = bytesB;
          await customStore.getState().verifyDocumentSource(docAId);
        }
        const openedB = await customStore.getState().openAsNewDocument(docAId);
        const docBId = openedB!.document.id;
        const staleDocB = { ...customStore.getState().documents.find((d) => d.id === docBId)! };
        expect(customStore.getState().activeDocumentId).toBe(docBId);
        expect(loadDocumentSourceSpy).toHaveBeenCalledTimes(0);

        // 2. Restore A's bytes on disk and gate BOTH `verifyDocumentSource(docAId)` and `listDocuments()`.
        onDiskBytes = bytesA;
        let markVerifyEntered!: () => void;
        const verifyEntered = new Promise<void>((resolve) => {
          markVerifyEntered = resolve;
        });
        let releaseVerifyGate!: () => void;
        const verifyGate = new Promise<void>((resolve) => {
          releaseVerifyGate = resolve;
        });
        const origVerify = customBackend.verifyDocumentSource.bind(customBackend);
        if (trigger !== 'relink') {
          vi.spyOn(customBackend, 'verifyDocumentSource').mockImplementationOnce(async (id) => {
            markVerifyEntered();
            await verifyGate;
            return origVerify(id);
          });
        }

        let markListEntered!: () => void;
        const listEntered = new Promise<void>((resolve) => {
          markListEntered = resolve;
        });
        let releaseListGate!: () => void;
        const listGate = new Promise<void>((resolve) => {
          releaseListGate = resolve;
        });
        const origList = customBackend.listDocuments.bind(customBackend);
        vi.spyOn(customBackend, 'listDocuments').mockImplementationOnce(async () => {
          markListEntered();
          await listGate;
          return origList();
        });

        let reclaimPromise: Promise<unknown> | null = null;
        if (trigger === 'open') {
          reclaimPromise = customStore.getState().openDocument();
        } else if (trigger === 'drop') {
          reclaimPromise = customStore
            .getState()
            .dropFiles([new File([bytesA], 'paper.pdf', { type: 'application/pdf' })]);
        } else if (trigger === 'native-drop') {
          // Simulate backend committing A via an alias path string that differs
          // from B's stored string while reporting `detachedDocumentIds: [docBId]`.
          const reattachedA = (await baseBackend.pickDocument())!.document;
          expect(reattachedA.id).toBe(docAId);
          nativeDropListener!({
            type: 'drop',
            documents: [{ ...reattachedA, filePath: '/docs/alias-paper.pdf' }],
            errors: [],
            batchSeq: 1,
            detachedDocumentIds: [docBId],
          });
        } else {
          await customStore.getState().reopenRecentDocument(docAId);
          reclaimPromise = customStore.getState().relinkDocument(docAId, false);
        }

        // Phase 1: While A's source verification is paused, B is ALREADY blocked
        // and ZERO calls reach the content backend (`loadDocumentSource` / `readTextStream`).
        if (trigger !== 'relink') {
          await verifyEntered;
          expect(customStore.getState().documentSourceVerifications[docBId]).toEqual({
            phase: 'pending',
            allowWindowedTxtBootstrap: false,
          });
          await expect(
            customStore.getState().content.loadDocumentSource(staleDocB),
          ).rejects.toMatchObject({ code: 'stream_cancelled' });
          await expect(
            customStore.getState().content.readTextStream(docBId, null, () => undefined),
          ).rejects.toMatchObject({ code: 'stream_cancelled' });
          expect(loadDocumentSourceSpy).toHaveBeenCalledTimes(0);
          expect(readTextStreamSpy).toHaveBeenCalledTimes(0);

          releaseVerifyGate();
        }

        // Phase 2: While supplementary `listDocuments()` is paused, B STILL cannot
        // reach the content backend.
        await listEntered;
        expect(customStore.getState().documentSourceVerifications[docBId]).toEqual({
          phase: 'pending',
          allowWindowedTxtBootstrap: false,
        });
        await expect(
          customStore.getState().content.loadDocumentSource(staleDocB),
        ).rejects.toMatchObject({ code: 'stream_cancelled' });
        await expect(
          customStore.getState().content.readTextStream(docBId, null, () => undefined),
        ).rejects.toMatchObject({ code: 'stream_cancelled' });
        expect(loadDocumentSourceSpy).toHaveBeenCalledTimes(0);
        expect(readTextStreamSpy).toHaveBeenCalledTimes(0);

        // Phase 3: After `listDocuments()` resolves, B is detached/missing and
        // even a stale snapshot call still never reaches the content backend.
        releaseListGate();
        if (reclaimPromise) {
          await reclaimPromise;
        } else {
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
        expect(
          customStore.getState().documents.find((d) => d.id === docBId)?.pathDetachedAt,
        ).toBeTruthy();
        expect(customStore.getState().documentSourceStatuses[docBId]?.state).toBe('missing');
        await expect(
          customStore.getState().content.loadDocumentSource(staleDocB),
        ).rejects.toMatchObject({ code: 'stream_cancelled' });
        expect(loadDocumentSourceSpy).toHaveBeenCalledTimes(0);
        expect(readTextStreamSpy).toHaveBeenCalledTimes(0);
      }
    });

    it('recovers a valid native drop after transient listDocuments failure without preempting later activations or letting delayed old drops revert a moved path (#234)', async () => {
      const bytesA = new TextEncoder().encode('%PDF-1.4\nPaper A original bytes');
      const bytesB = new TextEncoder().encode('%PDF-1.4\nPaper B replacement bytes');
      const bytesC = new TextEncoder().encode('%PDF-1.4\nPaper C unrelated bytes');

      // Case 1: Valid native drop restores A (detaching B), first `listDocuments()` fails,
      // then retrying verification on B recovers BOTH B (`missing`) AND A (bound, `ok`, active).
      {
        let onDiskBytes = bytesA;
        let nativeDropListener: ((event: FileDropEvent) => void) | null = null;
        const baseBackend = createMemoryBackend({
          library: { '/docs/paper.pdf': async () => onDiskBytes },
        });
        const customBackend: StudyBackend = {
          ...baseBackend,
          onFileDrop(listener) {
            nativeDropListener = listener;
            return () => {
              nativeDropListener = null;
            };
          },
        };
        const customStore = createStudySyncStore(customBackend);
        await customStore.getState().initialize();

        await customStore.getState().openDocument();
        const docAId = customStore.getState().activeDocumentId!;
        onDiskBytes = bytesB;
        await customStore.getState().verifyDocumentSource(docAId);
        const openedB = await customStore.getState().openAsNewDocument(docAId);
        const docBId = openedB!.document.id;
        expect(customStore.getState().activeDocumentId).toBe(docBId);
        expect(
          customStore.getState().documents.find((d) => d.id === docAId)?.pathDetachedAt,
        ).toBeTruthy();

        // Backend commits A reattachment & detaches B; inject one-time `listDocuments()` failure.
        onDiskBytes = bytesA;
        const reattachedA = (await baseBackend.pickDocument())!.document;
        expect(reattachedA.id).toBe(docAId);
        expect(reattachedA.pathDetachedAt).toBeNull();
        vi.spyOn(customBackend, 'listDocuments').mockRejectedValueOnce(
          new Error('transient list failure on native drop'),
        );

        nativeDropListener!({
          type: 'drop',
          documents: [reattachedA],
          errors: [],
          batchSeq: 1,
          detachedDocumentIds: [docBId],
        });
        await new Promise((resolve) => setTimeout(resolve, 0));

        // While list failed: B is gated in error, A has not been applied unconfirmed yet.
        expect(customStore.getState().documentSourceVerifications[docBId]?.phase).toBe('error');
        expect(
          customStore.getState().documents.find((d) => d.id === docAId)?.pathDetachedAt,
        ).toBeTruthy();

        // Retry verifying B -> `listDocuments()` succeeds -> B becomes `missing` AND A recovers cleanly!
        const verifiedB = await customStore.getState().verifyDocumentSource(docBId);
        expect(verifiedB?.state).toBe('missing');
        expect(
          customStore.getState().documents.find((d) => d.id === docBId)?.pathDetachedAt,
        ).toBeTruthy();
        expect(customStore.getState().documentSourceStatuses[docBId]?.state).toBe('missing');

        const recoveredA = customStore.getState().documents.find((d) => d.id === docAId)!;
        expect(recoveredA.pathDetachedAt).toBeNull();
        expect(recoveredA.filePath).toBe('/docs/paper.pdf');
        expect(customStore.getState().documentSourceStatuses[docAId]?.state).toBe('ok');
        expect(customStore.getState().documentSourceVerifications[docAId]).toEqual({
          phase: 'verified',
        });
        expect(customStore.getState().openDocumentIds).toContain(docAId);
        expect(customStore.getState().activeDocumentId).toBe(docAId);
      }

      // Case 2: User activates tab C before resync recovers -> A still recovers its binding
      // and status, but the older deferred drop MUST NOT preempt C's active tab.
      {
        let onDiskBytes = bytesA;
        let nativeDropListener: ((event: FileDropEvent) => void) | null = null;
        const baseBackend = createMemoryBackend({
          library: {
            '/docs/paper.pdf': async () => onDiskBytes,
            '/docs/other.pdf': bytesC,
          },
        });
        const customBackend: StudyBackend = {
          ...baseBackend,
          onFileDrop(listener) {
            nativeDropListener = listener;
            return () => {
              nativeDropListener = null;
            };
          },
        };
        const customStore = createStudySyncStore(customBackend);
        await customStore.getState().initialize();

        await customStore.getState().openDocument(); // paper.pdf (A)
        const docAId = customStore.getState().activeDocumentId!;
        await customStore.getState().openDocument(); // other.pdf (C)
        const docCId = customStore.getState().activeDocumentId!;
        customStore.getState().activateDocument(docAId);

        onDiskBytes = bytesB;
        await customStore.getState().verifyDocumentSource(docAId);
        const openedB = await customStore.getState().openAsNewDocument(docAId);
        const docBId = openedB!.document.id;
        expect(customStore.getState().activeDocumentId).toBe(docBId);

        onDiskBytes = bytesA;
        const reattachedA = (await baseBackend.pickDocument())!.document;
        expect(reattachedA.id).toBe(docAId);
        vi.spyOn(customBackend, 'listDocuments').mockRejectedValueOnce(
          new Error('transient list failure before tab switch'),
        );
        nativeDropListener!({
          type: 'drop',
          documents: [reattachedA],
          errors: [],
          batchSeq: 1,
          detachedDocumentIds: [docBId],
        });
        await new Promise((resolve) => setTimeout(resolve, 0));

        // User activates C before resync succeeds.
        customStore.getState().activateDocument(docCId);
        await new Promise((resolve) => setTimeout(resolve, 0));

        // A and B both resynced during `activateDocument(docCId)`'s source check,
        // and C REMAINS the active tab (never preempted by the older drop of A).
        expect(customStore.getState().activeDocumentId).toBe(docCId);
        expect(
          customStore.getState().documents.find((d) => d.id === docAId)?.pathDetachedAt,
        ).toBeNull();
        expect(customStore.getState().documentSourceStatuses[docAId]?.state).toBe('ok');
        expect(customStore.getState().openDocumentIds).toContain(docAId);
        expect(
          customStore.getState().documents.find((d) => d.id === docBId)?.pathDetachedAt,
        ).toBeTruthy();
        expect(customStore.getState().documentSourceStatuses[docBId]?.state).toBe('missing');
      }

      // Case 3: Delayed old native drop carrying `/docs/paper.pdf` arrives AFTER doc moved to
      // `/docs/moved.pdf`, fails `listDocuments()`, and later recovers after switching to C:
      // UI MUST stay on `/docs/moved.pdf` both during failure AND after recovery, and never steal focus.
      {
        const bytesDifferent = new TextEncoder().encode('%PDF-1.4\nDifferent file at old path');
        let onDiskOldPath = bytesA;
        let nativeDropListener: ((event: FileDropEvent) => void) | null = null;
        const baseBackend = createMemoryBackend({
          library: {
            '/docs/paper.pdf': async () => onDiskOldPath,
            '/docs/moved.pdf': bytesA,
            '/docs/other.pdf': bytesC,
          },
        });
        const customBackend: StudyBackend = {
          ...baseBackend,
          onFileDrop(listener) {
            nativeDropListener = listener;
            return () => {
              nativeDropListener = null;
            };
          },
        };
        const customStore = createStudySyncStore(customBackend);
        await customStore.getState().initialize();

        await customStore.getState().openDocument(); // paper.pdf
        const docId = customStore.getState().activeDocumentId!;
        const staleOldPathPayload = {
          ...customStore.getState().documents.find((d) => d.id === docId)!,
        };
        expect(staleOldPathPayload.filePath).toBe('/docs/paper.pdf');

        onDiskOldPath = bytesDifferent;
        await customStore.getState().openDocument(); // moved.pdf
        expect(customStore.getState().documents.find((d) => d.id === docId)?.filePath).toBe(
          '/docs/moved.pdf',
        );
        await customStore.getState().openDocument(); // other.pdf
        const docCId = customStore.getState().activeDocumentId!;

        vi.spyOn(customBackend, 'listDocuments').mockRejectedValueOnce(
          new Error('transient list failure on delayed drop'),
        );
        nativeDropListener!({
          type: 'drop',
          documents: [staleOldPathPayload],
          errors: [],
          batchSeq: 1,
        });
        await new Promise((resolve) => setTimeout(resolve, 0));

        // During failure: stays on `/docs/moved.pdf` (`ok`) and C stays active.
        expect(customStore.getState().documents.find((d) => d.id === docId)?.filePath).toBe(
          '/docs/moved.pdf',
        );
        expect(customStore.getState().documentSourceStatuses[docId]?.state).toBe('ok');
        expect(customStore.getState().activeDocumentId).toBe(docCId);

        // Deliver a newer native drop for C (batchSeq 2) before resync, then let `listDocuments()`
        // recover: UI stays on `/docs/moved.pdf` (`ok`), and C remains active (older batch 1 cannot preempt).
        const docC = customStore.getState().documents.find((d) => d.id === docCId)!;
        nativeDropListener!({
          type: 'drop',
          documents: [docC],
          errors: [],
          batchSeq: 2,
        });
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(customStore.getState().activeDocumentId).toBe(docCId);
        expect(customStore.getState().documents.find((d) => d.id === docId)?.filePath).toBe(
          '/docs/moved.pdf',
        );
        expect(customStore.getState().documentSourceStatuses[docId]?.state).toBe('ok');

        const verified = await customStore.getState().verifyDocumentSource(docId);
        expect(verified?.state).toBe('ok');
        expect(customStore.getState().documents.find((d) => d.id === docId)?.filePath).toBe(
          '/docs/moved.pdf',
        );
        expect(customStore.getState().activeDocumentId).toBe(docCId);
      }
    });

    it('does not let an earlier in-flight listDocuments snapshot consume or discard a newer pending authoritative open (#234)', async () => {
      const bytesA = new TextEncoder().encode('%PDF-1.4\nPaper A bytes for stale list test');
      const bytesB = new TextEncoder().encode('%PDF-1.4\nPaper B bytes for stale list test');
      const bytesC = new TextEncoder().encode('%PDF-1.4\nPaper C unrelated bytes');
      let onDiskPaperBytes = bytesA;
      let nativeDropListener: ((event: FileDropEvent) => void) | null = null;

      const baseBackend = createMemoryBackend({
        library: {
          '/docs/paper.pdf': async () => onDiskPaperBytes,
          '/docs/other.pdf': bytesC,
        },
      });
      const customBackend: StudyBackend = {
        ...baseBackend,
        onFileDrop(listener) {
          nativeDropListener = listener;
          return () => {
            nativeDropListener = null;
          };
        },
      };
      const customStore = createStudySyncStore(customBackend);
      await customStore.getState().initialize();

      // 1. Open A and C, replace A's file with B, and open B as a new document (A detached, B active).
      await customStore.getState().openDocument(); // paper.pdf (A)
      const docAId = customStore.getState().activeDocumentId!;
      await customStore.getState().openDocument(); // other.pdf (C)
      const docCId = customStore.getState().activeDocumentId!;
      const docC = { ...customStore.getState().documents.find((d) => d.id === docCId)! };
      customStore.getState().activateDocument(docAId);

      onDiskPaperBytes = bytesB;
      await customStore.getState().verifyDocumentSource(docAId);
      const openedB = await customStore.getState().openAsNewDocument(docAId);
      const docBId = openedB!.document.id;
      expect(
        customStore.getState().documents.find((d) => d.id === docAId)?.pathDetachedAt,
      ).toBeTruthy();

      // Capture the STALE backend snapshot BEFORE A is restored (A still detached, B still bound).
      const staleSnapshotBeforeReattach = await baseBackend.listDocuments();
      expect(staleSnapshotBeforeReattach.find((d) => d.id === docAId)?.pathDetachedAt).toBeTruthy();

      // 2. Start an unrelated native drop for C whose `listDocuments()` pauses on that stale snapshot.
      let markStaleListEntered!: () => void;
      const staleListEntered = new Promise<void>((resolve) => {
        markStaleListEntered = resolve;
      });
      let releaseStaleList!: () => void;
      const staleListGate = new Promise<void>((resolve) => {
        releaseStaleList = resolve;
      });
      const listSpy = vi.spyOn(customBackend, 'listDocuments');
      listSpy.mockImplementationOnce(async () => {
        markStaleListEntered();
        await staleListGate;
        return staleSnapshotBeforeReattach;
      });

      nativeDropListener!({
        type: 'drop',
        documents: [docC],
        errors: [],
        batchSeq: 1,
      });
      await staleListEntered;

      // 3. While C's stale `listDocuments()` is still paused, restore A in the backend
      //    and deliver A's native drop whose own `listDocuments()` fails (enqueuing A for retry).
      onDiskPaperBytes = bytesA;
      const reattachedA = (await baseBackend.pickDocument())!.document;
      expect(reattachedA.id).toBe(docAId);
      expect(reattachedA.pathDetachedAt).toBeNull();

      listSpy.mockRejectedValueOnce(new Error('transient failure on A native drop'));
      nativeDropListener!({
        type: 'drop',
        documents: [reattachedA],
        errors: [],
        batchSeq: 2,
        detachedDocumentIds: [docBId],
      });
      await new Promise((resolve) => setTimeout(resolve, 0));

      // A's own list failed: B is gated in error, A still shows detached until resync succeeds.
      expect(customStore.getState().documentSourceVerifications[docBId]?.phase).toBe('error');
      expect(
        customStore.getState().documents.find((d) => d.id === docAId)?.pathDetachedAt,
      ).toBeTruthy();

      // 4. Release C's older paused snapshot (which still shows A as detached!).
      //    It MUST neither apply the stale detached A nor consume/remove A's newer pending open.
      releaseStaleList();
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(
        customStore.getState().documents.find((d) => d.id === docAId)?.pathDetachedAt,
      ).toBeTruthy();

      // 5. Next source verification triggers a fresh `listDocuments()` read: A's pending open
      //    is STILL queued and now opens A cleanly with its bound path and `ok` status!
      const verifiedB = await customStore.getState().verifyDocumentSource(docBId);
      expect(verifiedB?.state).toBe('missing');

      const recoveredA = customStore.getState().documents.find((d) => d.id === docAId)!;
      expect(recoveredA.pathDetachedAt).toBeNull();
      expect(recoveredA.filePath).toBe('/docs/paper.pdf');
      expect(customStore.getState().documentSourceStatuses[docAId]?.state).toBe('ok');
      expect(customStore.getState().documentSourceVerifications[docAId]).toEqual({
        phase: 'verified',
      });
      expect(customStore.getState().openDocumentIds).toContain(docAId);
      expect(
        customStore.getState().documents.find((d) => d.id === docBId)?.pathDetachedAt,
      ).toBeTruthy();
      expect(customStore.getState().documentSourceStatuses[docBId]?.state).toBe('missing');
    });

    it('blocks displaced document content loads via pickDocument detachedDocumentIds when reclaiming through a directory alias path (#234)', async () => {
      const bytesA = new TextEncoder().encode('%PDF-1.4\nAliased picker paper A');
      const bytesB = new TextEncoder().encode('%PDF-1.4\nAliased picker paper B');
      let onDiskBytes = bytesA;

      const loadDocumentSourceSpy = vi.fn(async (document: StudyDocument) => ({
        kind: 'url' as const,
        url: `asset://${document.filePath}`,
      }));

      const baseBackend = createMemoryBackend({
        library: { '/real/paper.pdf': async () => onDiskBytes },
      });
      const customBackend: StudyBackend = {
        ...baseBackend,
        loadDocumentSource: loadDocumentSourceSpy,
      };
      const readTextStreamSpy = vi.spyOn(customBackend, 'readTextStream');
      const customStore = createStudySyncStore(customBackend);
      await customStore.getState().initialize();

      // 1. Open A at `/real/paper.pdf`, replace with B, and open B as a new document.
      await customStore.getState().openDocument();
      const docAId = customStore.getState().activeDocumentId!;
      onDiskBytes = bytesB;
      await customStore.getState().verifyDocumentSource(docAId);
      const openedB = await customStore.getState().openAsNewDocument(docAId);
      const docBId = openedB!.document.id;
      const staleDocB = { ...customStore.getState().documents.find((d) => d.id === docBId)! };
      expect(staleDocB.filePath).toBe('/real/paper.pdf');
      expect(customStore.getState().activeDocumentId).toBe(docBId);

      // 2. Restore A's bytes and simulate `pick_document` opening via a directory alias
      //    (`/alias/paper.pdf` !== `/real/paper.pdf`) while returning `detachedDocumentIds: [docBId]`.
      onDiskBytes = bytesA;
      const origPick = customBackend.pickDocument.bind(customBackend);
      vi.spyOn(customBackend, 'pickDocument').mockImplementationOnce(async () => {
        const picked = (await origPick())!;
        expect(picked.document.id).toBe(docAId);
        expect(picked.detachedDocumentIds).toEqual([docBId]);
        return {
          document: { ...picked.document, filePath: '/alias/paper.pdf' },
          ...(picked.detachedDocumentIds
            ? { detachedDocumentIds: picked.detachedDocumentIds }
            : {}),
        };
      });

      // Pause BOTH `verifyDocumentSource(docAId)` and `listDocuments()`.
      let markVerifyEntered!: () => void;
      const verifyEntered = new Promise<void>((resolve) => {
        markVerifyEntered = resolve;
      });
      let releaseVerifyGate!: () => void;
      const verifyGate = new Promise<void>((resolve) => {
        releaseVerifyGate = resolve;
      });
      const origVerify = customBackend.verifyDocumentSource.bind(customBackend);
      vi.spyOn(customBackend, 'verifyDocumentSource').mockImplementationOnce(async (id) => {
        markVerifyEntered();
        await verifyGate;
        return origVerify(id);
      });

      let markListEntered!: () => void;
      const listEntered = new Promise<void>((resolve) => {
        markListEntered = resolve;
      });
      let releaseListGate!: () => void;
      const listGate = new Promise<void>((resolve) => {
        releaseListGate = resolve;
      });
      const origList = customBackend.listDocuments.bind(customBackend);
      vi.spyOn(customBackend, 'listDocuments').mockImplementationOnce(async () => {
        markListEntered();
        await listGate;
        return origList();
      });

      const openPromise = customStore.getState().openDocument();

      // Phase 1: Source verification is paused -> B is ALREADY blocked by `detachedDocumentIds`
      // despite the different path string (`/alias/paper.pdf` vs `/real/paper.pdf`).
      await verifyEntered;
      expect(customStore.getState().documentSourceVerifications[docBId]).toEqual({
        phase: 'pending',
        allowWindowedTxtBootstrap: false,
      });
      await expect(
        customStore.getState().content.loadDocumentSource(staleDocB),
      ).rejects.toMatchObject({ code: 'stream_cancelled' });
      await expect(
        customStore.getState().content.readTextStream(docBId, null, () => undefined),
      ).rejects.toMatchObject({ code: 'stream_cancelled' });
      expect(loadDocumentSourceSpy).toHaveBeenCalledTimes(0);
      expect(readTextStreamSpy).toHaveBeenCalledTimes(0);

      // Phase 2: Release verification; supplementary `listDocuments()` is paused -> STILL 0 calls!
      releaseVerifyGate();
      await listEntered;
      expect(customStore.getState().documentSourceVerifications[docBId]).toEqual({
        phase: 'pending',
        allowWindowedTxtBootstrap: false,
      });
      await expect(
        customStore.getState().content.loadDocumentSource(staleDocB),
      ).rejects.toMatchObject({ code: 'stream_cancelled' });
      await expect(
        customStore.getState().content.readTextStream(docBId, null, () => undefined),
      ).rejects.toMatchObject({ code: 'stream_cancelled' });
      expect(loadDocumentSourceSpy).toHaveBeenCalledTimes(0);
      expect(readTextStreamSpy).toHaveBeenCalledTimes(0);

      // Phase 3: Release `listDocuments()` -> B is detached/missing and STILL 0 backend loads!
      releaseListGate();
      await openPromise;
      expect(
        customStore.getState().documents.find((d) => d.id === docBId)?.pathDetachedAt,
      ).toBeTruthy();
      expect(customStore.getState().documentSourceStatuses[docBId]?.state).toBe('missing');
      await expect(
        customStore.getState().content.loadDocumentSource(staleDocB),
      ).rejects.toMatchObject({ code: 'stream_cancelled' });
      expect(loadDocumentSourceSpy).toHaveBeenCalledTimes(0);
      expect(readTextStreamSpy).toHaveBeenCalledTimes(0);
    });

    it('invalidates deferred native-drop opens when the user explicitly closes the tab after queuing, during replay listDocuments, or during replay verification, while allowing a subsequent reopen (#234)', async () => {
      const bytesA = new TextEncoder().encode('%PDF-1.4\nPaper A close-invalidation bytes');
      const bytesB = new TextEncoder().encode('%PDF-1.4\nPaper B close-invalidation bytes');

      for (const closePhase of [
        'after-queue',
        'during-replay-list',
        'during-replay-verify',
      ] as const) {
        let nativeDropListener: ((event: FileDropEvent) => void) | null = null;
        const baseBackend = createMemoryBackend({
          library: {
            '/docs/a.pdf': bytesA,
            '/docs/b.pdf': bytesB,
          },
        });
        const customBackend: StudyBackend = {
          ...baseBackend,
          onFileDrop(listener) {
            nativeDropListener = listener;
            return () => {
              nativeDropListener = null;
            };
          },
        };
        const customStore = createStudySyncStore(customBackend);
        await customStore.getState().initialize();

        // 1. Open A and B, keeping B active.
        await customStore.getState().openDocument(); // a.pdf
        const docAId = customStore.getState().activeDocumentId!;
        await customStore.getState().openDocument(); // b.pdf
        const docBId = customStore.getState().activeDocumentId!;
        const docA = { ...customStore.getState().documents.find((d) => d.id === docAId)! };
        expect(customStore.getState().openDocumentIds).toEqual([docAId, docBId]);
        expect(customStore.getState().activeDocumentId).toBe(docBId);

        // 2. Drop A and fail its first `listDocuments()` so A enters the deferred retry queue.
        const origList = customBackend.listDocuments.bind(customBackend);
        const listSpy = vi.spyOn(customBackend, 'listDocuments');
        listSpy.mockRejectedValueOnce(new Error('transient list failure for queued A drop'));
        nativeDropListener!({
          type: 'drop',
          documents: [docA],
          errors: [],
          batchSeq: 1,
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(customStore.getState().openDocumentIds).toEqual([docAId, docBId]);
        expect(customStore.getState().activeDocumentId).toBe(docBId);

        // 3. Close A at the target phase while B triggers resync via `verifyDocumentSource(docBId)`.
        if (closePhase === 'after-queue') {
          customStore.getState().closeDocument(docAId);
          expect(customStore.getState().openDocumentIds).toEqual([docBId]);
          expect(customStore.getState().activeDocumentId).toBe(docBId);

          const verifiedB = await customStore.getState().verifyDocumentSource(docBId);
          expect(verifiedB?.state).toBe('ok');
        } else if (closePhase === 'during-replay-list') {
          let markReplayListEntered!: () => void;
          const replayListEntered = new Promise<void>((resolve) => {
            markReplayListEntered = resolve;
          });
          let releaseReplayList!: () => void;
          const replayListGate = new Promise<void>((resolve) => {
            releaseReplayList = resolve;
          });
          listSpy.mockImplementationOnce(async () => {
            markReplayListEntered();
            await replayListGate;
            return origList();
          });

          const verifyBPromise = customStore.getState().verifyDocumentSource(docBId);
          await replayListEntered;

          customStore.getState().closeDocument(docAId);
          expect(customStore.getState().openDocumentIds).toEqual([docBId]);
          expect(customStore.getState().activeDocumentId).toBe(docBId);

          releaseReplayList();
          const verifiedB = await verifyBPromise;
          expect(verifiedB?.state).toBe('ok');
        } else {
          const origVerify = customBackend.verifyDocumentSource.bind(customBackend);
          let markReplayVerifyEntered!: () => void;
          const replayVerifyEntered = new Promise<void>((resolve) => {
            markReplayVerifyEntered = resolve;
          });
          let releaseReplayVerify!: () => void;
          const replayVerifyGate = new Promise<void>((resolve) => {
            releaseReplayVerify = resolve;
          });
          const verifySpy = vi
            .spyOn(customBackend, 'verifyDocumentSource')
            .mockImplementation(async (id) => {
              if (id === docAId) {
                markReplayVerifyEntered();
                await replayVerifyGate;
              }
              return origVerify(id);
            });

          const verifyBPromise = customStore.getState().verifyDocumentSource(docBId);
          await replayVerifyEntered;

          customStore.getState().closeDocument(docAId);
          expect(customStore.getState().openDocumentIds).toEqual([docBId]);
          expect(customStore.getState().activeDocumentId).toBe(docBId);

          releaseReplayVerify();
          const verifiedB = await verifyBPromise;
          expect(verifiedB?.state).toBe('ok');
          verifySpy.mockRestore();
        }

        // 4. In every phase, A MUST remain closed and B MUST remain active.
        expect(customStore.getState().openDocumentIds).toEqual([docBId]);
        expect(customStore.getState().activeDocumentId).toBe(docBId);

        // 5. Actively opening A again after closing succeeds cleanly.
        await customStore.getState().openDocument(); // wraps around to /docs/a.pdf
        expect(customStore.getState().openDocumentIds).toEqual([docBId, docAId]);
        expect(customStore.getState().activeDocumentId).toBe(docAId);
        expect(customStore.getState().documentSourceStatuses[docAId]?.state).toBe('ok');
      }
    });

    it('still syncs displaced B to missing when A is closed before native drop listDocuments resolves (#234)', async () => {
      const bytesA = new TextEncoder().encode('%PDF-1.4\nPaper A bytes before close');
      const bytesB = new TextEncoder().encode('%PDF-1.4\nPaper B bytes displaced');
      let onDiskBytes = bytesA;
      let nativeDropListener: ((event: FileDropEvent) => void) | null = null;

      const baseBackend = createMemoryBackend({
        library: { '/docs/paper.pdf': async () => onDiskBytes },
      });
      const customBackend: StudyBackend = {
        ...baseBackend,
        onFileDrop(listener) {
          nativeDropListener = listener;
          return () => {
            nativeDropListener = null;
          };
        },
      };
      const customStore = createStudySyncStore(customBackend);
      await customStore.getState().initialize();

      // 1. Open A, replace with B, open B as new (A detached, B bound), then reopen A as a missing tab
      //    and keep B active so both A and B are open tabs.
      await customStore.getState().openDocument();
      const docAId = customStore.getState().activeDocumentId!;
      onDiskBytes = bytesB;
      await customStore.getState().verifyDocumentSource(docAId);
      const openedB = await customStore.getState().openAsNewDocument(docAId);
      const docBId = openedB!.document.id;
      await customStore.getState().reopenRecentDocument(docAId);
      customStore.getState().activateDocument(docBId);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(customStore.getState().openDocumentIds).toEqual([docBId, docAId]);
      expect(customStore.getState().activeDocumentId).toBe(docBId);

      // 2. Backend commits A reattachment (detaching B); pause `listDocuments()` on native drop.
      onDiskBytes = bytesA;
      const pickedA = (await baseBackend.pickDocument())!;
      expect(pickedA.document.id).toBe(docAId);
      expect(pickedA.detachedDocumentIds).toEqual([docBId]);

      const origList = customBackend.listDocuments.bind(customBackend);
      let markListEntered!: () => void;
      const listEntered = new Promise<void>((resolve) => {
        markListEntered = resolve;
      });
      let releaseList!: () => void;
      const listGate = new Promise<void>((resolve) => {
        releaseList = resolve;
      });
      vi.spyOn(customBackend, 'listDocuments').mockImplementationOnce(async () => {
        markListEntered();
        await listGate;
        return origList();
      });

      nativeDropListener!({
        type: 'drop',
        documents: [pickedA.document],
        errors: [],
        batchSeq: 1,
        detachedDocumentIds: pickedA.detachedDocumentIds ?? [],
      });
      await listEntered;

      // B is already gated as pending while `listDocuments()` is in flight.
      expect(customStore.getState().documentSourceVerifications[docBId]).toEqual({
        phase: 'pending',
        allowWindowedTxtBootstrap: false,
      });

      // 3. Close A BEFORE `listDocuments()` resolves, then release `listDocuments()`.
      customStore.getState().closeDocument(docAId);
      expect(customStore.getState().openDocumentIds).toEqual([docBId]);

      releaseList();
      await vi.waitFor(() => {
        expect(customStore.getState().documentSourceStatuses[docBId]?.state).toBe('missing');
      });

      // 4. A stays closed AND B automatically transitions to `missing` + `pathDetachedAt`
      //    with zero extra `verifyDocumentSource` calls needed.
      expect(customStore.getState().openDocumentIds).toEqual([docBId]);
      expect(customStore.getState().activeDocumentId).toBe(docBId);
      expect(
        customStore.getState().documents.find((d) => d.id === docBId)?.pathDetachedAt,
      ).toBeTruthy();
      expect(customStore.getState().documentSourceVerifications[docBId]).toEqual({
        phase: 'verified',
      });
    });

    it('does not reopen a tab closed while HTML dropFiles verification is pending, opens sibling files in the same batch, and allows dropping it again later (#234)', async () => {
      const bytesA = new TextEncoder().encode('%PDF-1.4\nHTML drop paper A');
      const bytesB = new TextEncoder().encode('%PDF-1.4\nHTML drop paper B');
      const bytesC = new TextEncoder().encode('%PDF-1.4\nHTML drop paper C');

      const customBackend = createMemoryBackend({ library: {} });
      const customStore = createStudySyncStore(customBackend);
      await customStore.getState().initialize();

      // 1. Open A and B via HTML drop; keep B active.
      await customStore
        .getState()
        .dropFiles([new File([bytesA], 'a.pdf', { type: 'application/pdf' })]);
      const docAId = customStore.getState().activeDocumentId!;
      await customStore
        .getState()
        .dropFiles([new File([bytesB], 'b.pdf', { type: 'application/pdf' })]);
      const docBId = customStore.getState().activeDocumentId!;
      expect(customStore.getState().openDocumentIds).toEqual([docAId, docBId]);
      expect(customStore.getState().activeDocumentId).toBe(docBId);

      // 2. Drop a batch containing already-open A and new sibling C; pause A's source verification.
      const origVerify = customBackend.verifyDocumentSource.bind(customBackend);
      let markVerifyEntered!: () => void;
      const verifyEntered = new Promise<void>((resolve) => {
        markVerifyEntered = resolve;
      });
      let releaseVerify!: () => void;
      const verifyGate = new Promise<void>((resolve) => {
        releaseVerify = resolve;
      });
      vi.spyOn(customBackend, 'verifyDocumentSource').mockImplementationOnce(async (id) => {
        expect(id).toBe(docAId);
        markVerifyEntered();
        await verifyGate;
        return origVerify(id);
      });

      const dropBatchPromise = customStore
        .getState()
        .dropFiles([
          new File([bytesA], 'a.pdf', { type: 'application/pdf' }),
          new File([bytesC], 'c.pdf', { type: 'application/pdf' }),
        ]);
      await verifyEntered;

      // 3. Close A while verification is paused, then let verification succeed.
      customStore.getState().closeDocument(docAId);
      expect(customStore.getState().openDocumentIds).toEqual([docBId]);

      releaseVerify();
      await dropBatchPromise;

      const docCId = customStore.getState().documents.find((d) => d.title === 'c')?.id;
      expect(docCId).toBeTruthy();

      // A stays closed while sibling C from the same batch opened and activated normally.
      expect(customStore.getState().openDocumentIds).not.toContain(docAId);
      expect(customStore.getState().openDocumentIds).toEqual([docBId, docCId]);
      expect(customStore.getState().activeDocumentId).toBe(docCId);

      // 4. Dropping A again AFTER closing opens and activates A cleanly.
      await customStore
        .getState()
        .dropFiles([new File([bytesA], 'a.pdf', { type: 'application/pdf' })]);
      expect(customStore.getState().openDocumentIds).toEqual([docBId, docCId, docAId]);
      expect(customStore.getState().activeDocumentId).toBe(docAId);
      expect(customStore.getState().documentSourceStatuses[docAId]?.state).toBe('ok');
    });
  });
});
