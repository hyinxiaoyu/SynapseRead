import { create } from 'zustand';

import {
  estimateCardSize,
  nextNodePosition,
  resolveNonOverlappingPosition,
  type NodeSize,
} from '@/features/mindmap/placement';
import { formatDropErrors } from '@/features/workspace/dropErrors';
import { createDefaultBackend, type StudyBackend } from '@/lib/backend';
import type { DropFilesOptions, MenuItemState, WindowChromeStyle } from '@/lib/backend/types';
import { flushBeforeClose, hasPendingBeforeCloseFlush } from '@/lib/flushBeforeClose';
import { describeError } from '@/lib/utils';
import {
  type AnchorLocation,
  type Annotation,
  annotationHasNote,
  type AnnotationPatch,
  type BookImportDecision,
  type Bookmark,
  bookmarkLocationKey,
  type CardPatch,
  type CatalogBookClassification,
  type CreateAnnotationOptions,
  type CreatedCard,
  DEFAULT_READING_PREFERENCES,
  DEFAULT_WORKSPACE_PANE_LAYOUT,
  type DeleteManagedCopyResult,
  type DocumentAnchorVerificationReport,
  type DocumentContentReader,
  type DocumentSourceStatus,
  type DroppedDocumentError,
  type DuplicatePdfLayoutChoice,
  type DuplicatePdfLayoutConflict,
  type DuplicatePdfLayoutResolution,
  INITIAL_LAN_SHARE_SNAPSHOT,
  type IpcError,
  type JumpRequest,
  type LanImportExecutionReport,
  type LanImportPlanResult,
  type LanImportProgress,
  type LanImportSessionInfo,
  type LanInterface,
  type LanRecentSourceAddress,
  type LanShareEventPayload,
  type LanShareSnapshot,
  type LanShareStartInput,
  type LanTrustedReceiver,
  type LanTrustedReceiverUpdateInput,
  type MarkdownExportResult,
  type MindMapEdge,
  type MindMapNode,
  type NoteCard,
  type OpenAsNewDocumentResult,
  type ReaderHighlight,
  type ReaderSelection,
  type TextWindowSessionInfo,
  DEFAULT_PDF_LAYOUT,
  type PdfLayout,
  type PlanProgress,
  type ReadingPreferences,
  type RelinkDocumentResult,
  type RestoredCard,
  type RestoredEdge,
  type StudyDocument,
  type StudyNotebook,
  type Viewport,
  type WorkspacePaneLayout,
  isCatalogBookClassification,
  isLanImportExecutionReport,
  isLanImportPlanResult,
  isLanImportProgress,
  isLanShareSnapshot,
} from '@/types/domain';

export const DEFAULT_NOTEBOOK_TITLE = 'My Notebook';
export const DEFAULT_EXCERPT_COLOR = '#fde047';
export const DEFAULT_OWN_CARD_TITLE = 'Untitled card';

export interface CreateOwnCardOptions {
  /** Initial card title; defaults to `DEFAULT_OWN_CARD_TITLE`. */
  title?: string;
  /** Explicit canvas coordinates (e.g. double-click or "New Card Here"). Creates a root card near this point without overlapping existing cards. */
  position?: { x: number; y: number };
}

export interface DeletedAnnotationSnapshot {
  annotation: Annotation;
  opId?: number;
}

export interface DeletedCardSnapshot {
  card: NoteCard;
  nodes: MindMapNode[];
  edges: MindMapEdge[];
  childParentLinks: Array<[string, string]>;
  opId?: number;
}

export interface DeletedEdgeSnapshot {
  edge: MindMapEdge;
  unnestedNodeId: string | null;
  opId?: number;
  /** True while `backend.deleteEdge` is still in flight; cleared once persisted. */
  pending?: boolean;
}

export type DeletionKind = 'annotation' | 'card' | 'edge';

/** Subscribable undoable deletion record, registered synchronously when a delete is queued (#186). */
export interface UndoableDeletion {
  opId: number;
  kind: DeletionKind;
  targetId: string;
  /** Owning document for `'annotation'` deletions, scoping highlight Undo to its tab (#253). */
  documentId?: string;
}

export interface LanShareSliceState {
  interfaces: LanInterface[];
  snapshot: LanShareSnapshot;
  loading: boolean;
  error: IpcError | null;
}

export type LanImportPhase =
  | 'idle'
  | 'connecting'
  | 'disconnecting'
  | 'catalog'
  | 'planning'
  | 'preview'
  | 'importing'
  | 'results';

export interface LanImportSliceState {
  phase: LanImportPhase;
  session: LanImportSessionInfo | null;
  catalog: CatalogBookClassification[];
  plan: LanImportPlanResult | null;
  planProgress: PlanProgress | null;
  executionProgress: LanImportProgress | null;
  executionReport: LanImportExecutionReport | null;
  activeOperationId: string | null;
  error: IpcError | null;
}

const INITIAL_LAN_SHARE_SLICE: LanShareSliceState = {
  interfaces: [],
  snapshot: { ...INITIAL_LAN_SHARE_SNAPSHOT },
  loading: false,
  error: null,
};

const INITIAL_LAN_IMPORT_SLICE: LanImportSliceState = {
  phase: 'idle',
  session: null,
  catalog: [],
  plan: null,
  planProgress: null,
  executionProgress: null,
  executionReport: null,
  activeOperationId: null,
  error: null,
};

function toIpcError(error: unknown): IpcError {
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string' &&
    'message' in error &&
    typeof error.message === 'string'
  ) {
    return { code: error.code, message: error.message };
  }
  return { code: 'internal', message: describeError(error) };
}

/** Reopen Closed Tab keeps a bounded history: nobody reopens the 21st-last tab. */
const MAX_CLOSED_TABS = 20;

export { estimateCardSize, nextNodePosition, resolveNonOverlappingPosition, type NodeSize };

type LoadStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface DropFeedback {
  /** `'error'` when nothing in the drop could open; `'partial'` when some files opened and others failed. */
  kind: 'error' | 'partial';
  message: string;
  nonce: number;
}

export interface PendingRelinkLayoutConflict {
  conflict: DuplicatePdfLayoutConflict;
  confirmInPlace: boolean;
  /** True when a prior confirmation saw a stale file, duplicate, or layout and was refreshed (#214). */
  refreshedAfterChange?: boolean;
  /** Set while a layout confirmation request for this conflict is in flight (#214). */
  submittingChoice?: DuplicatePdfLayoutChoice;
}

/** Per-document source verification gate for restored tabs (#218). */
export type DocumentSourceVerificationState =
  | { phase: 'pending'; allowWindowedTxtBootstrap: boolean }
  | { phase: 'verified' }
  | { phase: 'error'; message: string };

export interface StudySyncState {
  status: LoadStatus;
  /** Latest non-drop failure, shown to the user until dismissed. */
  error: string | null;
  /** Latest batch drag-and-drop outcome (all-fail alert or partial-success notice, #130). */
  dropFeedback: DropFeedback | null;
  backendKind: StudyBackend['kind'];
  /** What readers load documents through; they get nothing else from the backend. */
  content: DocumentContentReader;

  documents: StudyDocument[];
  documentSourceStatuses: Record<string, DocumentSourceStatus>;
  /** Per-document verification gate preventing unverified content or writes on restored tabs (#218). */
  documentSourceVerifications: Record<string, DocumentSourceVerificationState>;
  /** Pending duplicate PDF layout choices awaiting explicit user selection on relink (#214). */
  pendingRelinkLayoutConflicts: Record<string, PendingRelinkLayoutConflict>;
  /** Documents with a `relinkDocument` request currently in flight (#214). */
  relinkingDocumentIds: Record<string, boolean>;
  relinkedNonceByDocumentId: Record<string, number>;
  /**
   * Reader-reported anchor verification results per document after a
   * content-changing relink (#181). Entries apply only while `fileHash` matches
   * the document's current `fileHash`.
   */
  anchorVerificationByDocumentId: Record<string, DocumentAnchorVerificationReport>;
  openDocumentIds: string[];
  activeDocumentId: string | null;
  /**
   * Documents closed this session, most recently closed last. In memory only:
   * ⇧⌘T brings one back and its tab is gone on the next launch, like the
   * session's other tab state.
   */
  closedDocumentIds: string[];
  /**
   * Documents currently locked by a close-and-flush / close-and-apply sequence.
   * Reopening a locked document is ignored until its lock is released.
   */
  lockedDocumentIds: string[];
  isDraggingFile: boolean;
  /** Immersive reading: chrome collapsed. Part of the session, so it survives a restart. */
  immersive: boolean;
  /** Persisted MindMap and Inspector pane visibility and widths across relaunch (#119). */
  paneLayout: WorkspacePaneLayout;
  /** Whether the window is full screen, however it got there. */
  fullscreen: boolean;
  /**
   * Focus mode entered full screen itself (`focusModeFullScreen`), so leaving focus
   * mode leaves full screen too. Full screen the reader chose is never touched.
   */
  fullscreenFromFocusMode: boolean;
  chromeStyle: WindowChromeStyle;
  readingPreferences: ReadingPreferences;
  /**
   * Layouts of open PDFs, by document id. An entry is loaded before its viewer
   * mounts and dropped when the tab closes, so reopening reads the saved layout.
   */
  pdfLayouts: Record<string, PdfLayout>;
  bookmarks: Bookmark[];

  notebook: StudyNotebook | null;
  annotations: Annotation[];
  deletedAnnotationHistory: DeletedAnnotationSnapshot[];
  deletedCardHistory: DeletedCardSnapshot[];
  deletedEdgeHistory: DeletedEdgeSnapshot[];
  /**
   * Ordered stack of currently undoable deletions (including card and edge deletions
   * still queued on `cardGraphQueue`), newest last. Drives `edit.undoDelete` availability,
   * menu title, and routing so queued deletes are immediately visible to Undo (#186, #183).
   */
  undoableDeletions: UndoableDeletion[];
  /** Order of undoable deletions across highlights, cards, and links, newest last. */
  deletionOrder: DeletionKind[];
  /** Highest `opId` whose deletion has persisted on the backend; failed deletes never advance it. */
  lastConfirmedDeletionOpId: number;
  cards: NoteCard[];
  nodes: MindMapNode[];
  edges: MindMapEdge[];

  /** Reader -> MindMap: what the reader currently has selected. */
  selection: ReaderSelection | null;
  isExcerpting: boolean;
  /** Annotations currently being promoted to MindMap cards (deletion held off until committed, #124). */
  excerptingAnnotationIds: string[];
  /** The card highlighted on the canvas and shown in the inspector. */
  selectedNodeId: string | null;
  /**
   * The card the next excerpt nests under. Only the reader sets it, by selecting a
   * card on the canvas: the card an excerpt selects is not a choice they made, so
   * consecutive excerpts stay separate roots instead of chaining (#96).
   */
  nestingTargetNodeId: string | null;
  /** Monotonic count of explicit nesting-target mutations, to guard double-click rollback (#127). */
  nestingTargetNonce: number;
  /** Store -> MindMap: a card to bring into view once the canvas is showing. */
  revealRequest: RevealRequest | null;
  /** Store -> Workspace/Inspector: open Inspector and focus Notes for this card (#119). */
  inspectRequest: InspectRequest | null;
  /** Monotonic count of successful excerpts, so announcements fire even back-to-back. */
  excerptNonce: number;
  /** Title of the parent card for the most recent excerpt, or `null` when added as a root (#127). */
  lastExcerptParentTitle: string | null;
  /** Latest measured card dimensions reported by the canvas, by node id (#128). */
  nodeSizes: Record<string, NodeSize>;
  /** MindMap -> Reader: the jump the reader for that document should perform. */
  jumpRequest: JumpRequest | null;

  /** Session-scoped LAN sharing state (ADR 0008, #144). */
  lanShare: LanShareSliceState;
  /** Session-scoped LAN import state (ADR 0008, #144). */
  lanImport: LanImportSliceState;
  /** Remembered source-side paired receivers for opt-in code-free reconnect (#244). */
  lanTrustedReceivers: LanTrustedReceiver[];
  /** Recently connected LAN source addresses in MRU order (#243). */
  lanRecentSourceAddresses: LanRecentSourceAddress[];
  /** Whether this receiver has saved source pairing credentials eligible for code-free reconnect (#244). */
  lanHasSavedPairings: boolean;

  initialize(): Promise<void>;
  dismissError(): void;
  dismissDropFeedback(): void;

  openDocument(): Promise<void>;
  reopenRecentDocument(documentId: string): Promise<void>;
  hideRecentDocument(documentId: string): Promise<void>;
  restoreRecentDocument(documentId: string): Promise<void>;
  deleteManagedDocumentCopy(documentId: string): Promise<DeleteManagedCopyResult | null>;
  reportDocumentTitle(documentId: string, title: string, expectedFileHash: string): Promise<void>;
  setDocumentBilingualSwapped(documentId: string, swapped: boolean): Promise<void>;
  /** Records reader-verified anchor match/mismatch outcomes for a document's current `fileHash` (#181). */
  reportAnchorVerification(report: DocumentAnchorVerificationReport): void;
  /** Reopens the most recently closed tab that is not already open again. */
  reopenClosedDocument(): Promise<void>;
  verifyDocumentSource(documentId: string): Promise<DocumentSourceStatus | null>;
  relinkDocument(
    documentId: string,
    confirmInPlace?: boolean,
    duplicateLayoutResolution?: DuplicatePdfLayoutResolution,
  ): Promise<RelinkDocumentResult | null>;
  openAsNewDocument(documentId: string): Promise<OpenAsNewDocumentResult | null>;
  cancelRelinkLayoutConflict(documentId: string): void;
  dropFiles(files: readonly File[], options?: DropFilesOptions): Promise<void>;
  activateDocument(documentId: string): void;
  closeDocument(documentId: string): void;
  /**
   * Closes an open document, waits for its mounted viewer to unmount and enqueue
   * any final cursor write, then waits for all in-flight cursor writes to settle.
   */
  closeDocumentAndFlush(documentId: string): Promise<void>;
  /** Waits until all in-flight `updateDocumentCursor` writes for `documentId` settle. */
  flushCursorWrites(documentId: string): Promise<void>;
  /**
   * Registers a mounted workspace UI host (which renders `<ReaderPane>` and its
   * viewers as soon as `status === 'ready'`) so restored TXT tabs reuse their
   * windowed-session hash check instead of running a duplicate pass (#218).
   */
  registerWorkspaceHost(): () => void;
  /**
   * Registers a mounted viewer instance for `documentId` and returns an unregister
   * callback to invoke on unmount after the viewer's own cleanup has run.
   */
  registerMountedViewer(documentId: string): () => void;
  /**
   * Acquires a reference-counted reopen lock for `documentId` and returns an
   * idempotent release function. While locked, open, reopen, activate, and jump
   * paths will not open or activate `documentId`.
   */
  lockDocument(documentId: string): () => void;
  /** Runs `run` while holding a reopen lock on `documentId`. */
  withDocumentLock<T>(documentId: string, run: () => Promise<T>): Promise<T>;
  /**
   * Reloads `documentId` via `backend.listDocuments()`, upserting it in `documents`.
   * If it was previously `missing` and its `filePath` changed, resets its source
   * status to `ok` and increments `relinkedNonceByDocumentId[documentId]`.
   */
  refreshDocument(documentId: string): Promise<StudyDocument | null>;
  /**
   * Reloads bookmarks via `backend.listBookmarks()` and replaces only bookmarks
   * belonging to `documentId`.
   */
  refreshBookmarks(documentId: string): Promise<void>;
  /** `progress` is how far through the document the anchor is, `0..1`, if known. */
  reportCursor(
    documentId: string,
    anchor: StudyDocument['lastCursorAnchor'],
    progress?: number,
  ): void;
  setImmersive(immersive: boolean): void;
  setPaneLayout(patch: Partial<WorkspacePaneLayout>): void;
  setFullscreen(fullscreen: boolean): Promise<void>;
  /** Native menu choices, as command ids. Thin pass-throughs to the backend. */
  onMenuCommand(listener: (commandId: string) => void): () => void;
  setMenuItemStates(states: readonly MenuItemState[]): Promise<void>;
  /** Runs an async flush hook before the native window closes or quits (#117). */
  onBeforeClose(listener: () => Promise<void>): () => void;

  /** A loadable URL for an annotation's capture, or `null` if it has no image. */
  captureUrl(annotationId: string): Promise<string | null>;

  setSelection(selection: ReaderSelection | null): void;
  excerptSelection(): Promise<void>;
  /** Sends an existing highlight or underline to the MindMap without duplicating it (#124). */
  excerptAnnotation(annotationId: string): Promise<void>;
  /** Creates a reader-authored card without a source excerpt (#186). */
  createOwnCard(options?: CreateOwnCardOptions): Promise<CreatedCard | null>;
  /** Opens the MindMap and reveals and selects the card backed by `annotationId` (#124). */
  showAnnotationCard(annotationId: string): void;
  createAnnotationFromSelection(options?: CreateAnnotationOptions): Promise<Annotation | null>;
  /** Persists an annotation edit; resolves to `false` when the backend write fails (#124). */
  updateAnnotation(annotationId: string, patch: AnnotationPatch): Promise<boolean>;
  /** Re-anchors an annotation onto a reader-found location in the updated file (#181). */
  reanchorAnnotation(
    annotationId: string,
    anchor: AnchorLocation,
    locationLabel: string | null,
    expectedFileHash: string,
    excerptText?: string | null,
  ): Promise<boolean>;
  removeAnnotation(annotationId: string): Promise<void>;
  undoRemoveAnnotation(opId?: number, documentId?: string): Promise<Annotation | null>;
  jumpToAnnotation(annotationId: string): void;
  jumpToNode(nodeId: string, annotationId?: string): void;
  completeJump(nonce: number): void;

  /** The reader's own selection on the canvas; it also sets the nesting target. */
  selectNode(nodeId: string | null): void;
  /** Selects a card visually without changing the nesting target (#127). */
  setSelectedNode(nodeId: string | null): void;
  /** Sets or clears the nesting target without changing the selected card (#127). */
  setNestingTarget(nodeId: string | null): void;
  /** Selects a card without making it the nesting target, and asks the canvas to show it. */
  revealNode(nodeId: string, parentTitle?: string | null): void;
  completeReveal(nonce: number): void;
  /** Selects a card (without changing nesting target) and asks Inspector to open and focus Notes (or Title). */
  inspectNode(nodeId: string, focusField?: 'title' | 'notes'): void;
  completeInspect(nonce: number): void;
  /** Records measured DOM card sizes from the canvas for non-overlapping placement (#128). */
  reportNodeSizes(sizes: Readonly<Record<string, NodeSize>>): void;
  /** Updates position in memory only: called for every frame of a drag. */
  dragNode(nodeId: string, posX: number, posY: number): void;
  /** Persists the node's layout: uses `position` when provided, otherwise the store's current coordinates. */
  commitNodeLayout(nodeId: string, position?: { posX: number; posY: number }): Promise<void>;
  connectNodes(sourceNodeId: string, targetNodeId: string): Promise<void>;
  removeEdge(edgeId: string): Promise<void>;
  undoRemoveEdge(opId?: number): Promise<RestoredEdge | null>;
  /** Persists a card edit; resolves to `false` when the backend write fails. */
  updateCard(cardId: string, patch: CardPatch): Promise<boolean>;
  removeCard(cardId: string): Promise<void>;
  undoRemoveCard(opId?: number): Promise<RestoredCard | null>;
  saveViewport(viewport: Viewport): Promise<void>;
  updateReadingPreferences(patch: Partial<ReadingPreferences>): Promise<void>;
  /** Loads a PDF's layout into `pdfLayouts`, falling back to the default on failure. */
  loadPdfLayout(documentId: string): Promise<void>;
  /** Records and persists a PDF's whole layout. */
  savePdfLayout(documentId: string, layout: PdfLayout): Promise<void>;

  addBookmark(
    documentId: string,
    anchor: AnchorLocation,
    label?: string,
    expectedFileHash?: string,
  ): Promise<Bookmark | null>;
  removeBookmark(bookmarkId: string): Promise<void>;
  restoreBookmark(bookmarkId: string): Promise<Bookmark | null>;
  toggleBookmark(
    documentId: string,
    anchor: AnchorLocation,
    label?: string,
    expectedFileHash?: string,
  ): Promise<void>;
  jumpToBookmark(bookmarkId: string): void;
  /** Exports the active notebook as Markdown via the native save panel (#187). */
  exportNotebookMarkdown(): Promise<MarkdownExportResult | null>;

  // ---- LAN Book Sync actions (ADR 0008, #144) -----------------------------
  loadLanInterfaces(): Promise<LanInterface[]>;
  startLanShare(input: LanShareStartInput): Promise<LanShareSnapshot | null>;
  refreshLanShareStatus(): Promise<LanShareSnapshot | null>;
  regenerateLanShareCode(): Promise<LanShareSnapshot | null>;
  stopLanShare(): Promise<LanShareSnapshot | null>;
  disconnectLanSharePeer(): Promise<LanShareSnapshot | null>;
  loadLanTrustedReceivers(): Promise<LanTrustedReceiver[]>;
  updateLanTrustedReceiver(
    input: LanTrustedReceiverUpdateInput,
  ): Promise<LanTrustedReceiver | null>;
  forgetLanTrustedReceiver(pairingId: string): Promise<boolean>;
  clearLanShareError(): void;

  loadLanImportHistory(): Promise<void>;
  connectLanImport(address: string, code: string | null): Promise<LanImportSessionInfo | null>;
  refreshLanImportCatalog(): Promise<CatalogBookClassification[]>;
  planLanImport(bookIds: string[]): Promise<LanImportPlanResult | null>;
  executeLanImport(decisions: BookImportDecision[]): Promise<LanImportExecutionReport | null>;
  cancelLanImportOperation(): Promise<boolean>;
  /** Returns to catalog selection while keeping the paired session alive (`R3-09`). */
  backToLanImportCatalog(): Promise<void>;
  disconnectLanImport(): Promise<void>;
  clearLanImportError(): void;
}

export interface RevealRequest {
  nonce: number;
  nodeId: string;
  /** Title of the parent card when this reveal came from nesting an excerpt (#127). */
  parentTitle?: string | null;
  /** True when the reader explicitly asked to show this card, opening a collapsed MindMap (#124). */
  openMindMap?: boolean;
}

export interface InspectRequest {
  nonce: number;
  nodeId: string;
  /** Which field to focus once the Inspector opens (`'notes'` by default, `'title'` for new own cards #186). */
  focusField?: 'title' | 'notes';
}

/** Resolves the active nesting target card's title, or `null` when none is set (#127). */
export function selectNestingTargetTitle(
  nodes: readonly MindMapNode[],
  cards: readonly NoteCard[],
  nestingTargetNodeId: string | null,
): string | null {
  if (!nestingTargetNodeId) return null;
  const node = nodes.find((candidate) => candidate.id === nestingTargetNodeId);
  if (!node) return null;
  const card = cards.find((candidate) => candidate.id === node.cardId);
  return card?.title ?? null;
}

export function selectHighlights(
  annotations: readonly Annotation[],
  documentId: string,
): ReaderHighlight[] {
  return annotations
    .filter((annotation) => annotation.documentId === documentId)
    .map((annotation) => ({
      annotationId: annotation.id,
      anchor: annotation.anchor,
      color: annotation.color,
      style: annotation.style,
      hasNote: annotationHasNote(annotation),
    }));
}

export function selectDocumentAnnotations(
  annotations: readonly Annotation[],
  documentId: string,
): Annotation[] {
  return annotations.filter((annotation) => annotation.documentId === documentId);
}

export function selectBookmarks(bookmarks: readonly Bookmark[], documentId: string): Bookmark[] {
  return bookmarks.filter((bookmark) => bookmark.documentId === documentId);
}

/**
 * Format-agnostic check for whether an annotation needs review because its
 * document was relinked to different bytes and the reader has not verified a
 * match against the current `fileHash` (#181).
 */
export function isAnnotationNeedsReview(
  annotation: Pick<Annotation, 'id' | 'documentId' | 'sourceFileHash' | 'excerptText'>,
  documents: readonly StudyDocument[],
  verifications: Readonly<Record<string, DocumentAnchorVerificationReport>>,
): boolean {
  const document = documents.find((candidate) => candidate.id === annotation.documentId);
  if (!document) return false;
  const report = verifications[document.id];
  const validReport = report && report.fileHash === document.fileHash ? report : null;
  if (validReport) {
    if (validReport.mismatchedAnnotationIds.includes(annotation.id)) return true;
    if (validReport.matchedAnnotationIds.includes(annotation.id)) return false;
  }
  if (annotation.sourceFileHash && annotation.sourceFileHash !== document.fileHash) {
    return true;
  }
  // Pre-v21 image/area captures carry neither a source hash nor excerpt text to verify.
  if (
    annotation.sourceFileHash === null &&
    (!annotation.excerptText || annotation.excerptText.trim() === '')
  ) {
    return true;
  }
  return false;
}

/** Format-agnostic check for whether a bookmark needs review after a content-changing relink (#181). */
export function isBookmarkNeedsReview(
  bookmark: Pick<Bookmark, 'id' | 'documentId' | 'sourceFileHash'>,
  documents: readonly StudyDocument[],
  verifications: Readonly<Record<string, DocumentAnchorVerificationReport>>,
): boolean {
  const document = documents.find((candidate) => candidate.id === bookmark.documentId);
  if (!document) return false;
  const report = verifications[document.id];
  const validReport = report && report.fileHash === document.fileHash ? report : null;
  if (validReport) {
    if (validReport.mismatchedBookmarkIds.includes(bookmark.id)) return true;
    if (validReport.matchedBookmarkIds.includes(bookmark.id)) return false;
  }
  return !bookmark.sourceFileHash || bookmark.sourceFileHash !== document.fileHash;
}

/** True when any source annotation linked to `card` needs review after a file change (#181). */
export function isCardNeedsReview(
  card: Pick<NoteCard, 'annotationIds'>,
  annotations: readonly Annotation[],
  documents: readonly StudyDocument[],
  verifications: Readonly<Record<string, DocumentAnchorVerificationReport>>,
): boolean {
  if (card.annotationIds.length === 0) return false;
  return card.annotationIds.some((annotationId) => {
    const annotation = annotations.find((candidate) => candidate.id === annotationId);
    return (
      annotation !== undefined && isAnnotationNeedsReview(annotation, documents, verifications)
    );
  });
}

/** Count of MindMap cards whose source passage needs review (#181). */
export function selectCardsNeedingReviewCount(
  cards: readonly NoteCard[],
  annotations: readonly Annotation[],
  documents: readonly StudyDocument[],
  verifications: Readonly<Record<string, DocumentAnchorVerificationReport>>,
): number {
  let count = 0;
  for (const card of cards) {
    if (isCardNeedsReview(card, annotations, documents, verifications)) count += 1;
  }
  return count;
}

function sameIdList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

/** Most recently opened documents first (excluding hidden entries), falling back to `createdAt`. */
export function selectRecentDocuments(documents: readonly StudyDocument[]): StudyDocument[] {
  return documents
    .filter((document) => !document.hiddenFromRecentAt)
    .sort((a, b) => {
      const aTime = a.lastOpenedAt ?? a.createdAt;
      const bTime = b.lastOpenedAt ?? b.createdAt;
      if (aTime !== bTime) return bTime.localeCompare(aTime);
      return b.id.localeCompare(a.id);
    });
}

/**
 * Managed-library documents (e.g. LAN-synced books stored under `<app-data>/library/`)
 * that were hidden from Recent, newest-hidden first (#225).
 */
export function selectHiddenManagedDocuments(documents: readonly StudyDocument[]): StudyDocument[] {
  return documents
    .filter((document) => Boolean(document.hiddenFromRecentAt) && Boolean(document.isManagedCopy))
    .sort((a, b) => {
      const aHidden = a.hiddenFromRecentAt ?? '';
      const bHidden = b.hiddenFromRecentAt ?? '';
      if (aHidden !== bHidden) return bHidden.localeCompare(aHidden);
      const aTime = a.lastOpenedAt ?? a.createdAt;
      const bTime = b.lastOpenedAt ?? b.createdAt;
      if (aTime !== bTime) return bTime.localeCompare(aTime);
      return b.id.localeCompare(a.id);
    });
}

/** The closed-tab stack without a tab that is open again. */
function withoutClosed(closedDocumentIds: readonly string[], documentId: string): string[] {
  return closedDocumentIds.filter((id) => id !== documentId);
}

/**
 * The document ⇧⌘T would reopen: the newest closed tab that still exists and is
 * not open again. Undefined when Reopen Closed Tab would do nothing.
 */
export function selectReopenableDocumentId(
  closedDocumentIds: readonly string[],
  openDocumentIds: readonly string[],
  documents: readonly StudyDocument[],
  lockedDocumentIds: readonly string[] = [],
): string | null {
  for (let index = closedDocumentIds.length - 1; index >= 0; index -= 1) {
    const id = closedDocumentIds[index];
    if (id === undefined) continue;
    // A tab opened again by Open or Recent is no longer a closed tab.
    if (openDocumentIds.includes(id)) continue;
    if (lockedDocumentIds.includes(id)) continue;
    if (!documents.some((document) => document.id === id)) continue;
    return id;
  }
  return null;
}

function resolveAnnotationDeletionDocumentId(
  entry: UndoableDeletion,
  deletedAnnotationHistory: readonly DeletedAnnotationSnapshot[],
): string | null {
  if (entry.documentId !== undefined) return entry.documentId;
  for (let index = deletedAnnotationHistory.length - 1; index >= 0; index -= 1) {
    const snap = deletedAnnotationHistory[index];
    if (
      snap &&
      ((entry.opId > 0 && snap.opId === entry.opId) || snap.annotation.id === entry.targetId)
    ) {
      return snap.annotation.documentId;
    }
  }
  return null;
}

function findLatestHistoryAnnotationForDocument(
  deletedAnnotationHistory: readonly DeletedAnnotationSnapshot[],
  documentId: string | null,
): DeletedAnnotationSnapshot | null {
  if (documentId === null) return null;
  for (let index = deletedAnnotationHistory.length - 1; index >= 0; index -= 1) {
    const snap = deletedAnnotationHistory[index];
    if (snap?.annotation.documentId === documentId) return snap;
  }
  return null;
}

/**
 * Returns the latest undoable deletion visible in the current context (including
 * card/edge deletions still queued on `cardGraphQueue`), so Undo availability,
 * menu title, and routing all read one source of truth (#186, #253).
 *
 * Highlight deletions are scoped to `documentId` (defaulting to the active tab)
 * so ⌘Z in one document never silently restores a highlight deleted in another;
 * MindMap card and link deletions stay reachable across tabs. Falls back to
 * legacy history arrays if a unit test seeds them directly via `setState`.
 */
export function selectLatestUndoableDeletion(
  state: Pick<
    StudySyncState,
    | 'activeDocumentId'
    | 'undoableDeletions'
    | 'deletedCardHistory'
    | 'deletedEdgeHistory'
    | 'deletedAnnotationHistory'
    | 'deletionOrder'
  >,
  documentId: string | null | undefined = state.activeDocumentId,
): UndoableDeletion | null {
  const targetDocumentId = documentId === undefined ? state.activeDocumentId : documentId;
  if (state.undoableDeletions.length > 0) {
    for (let index = state.undoableDeletions.length - 1; index >= 0; index -= 1) {
      const entry = state.undoableDeletions[index];
      if (!entry) continue;
      if (entry.kind !== 'annotation') return entry;
      if (
        targetDocumentId !== null &&
        resolveAnnotationDeletionDocumentId(entry, state.deletedAnnotationHistory) ===
          targetDocumentId
      ) {
        return entry;
      }
    }
    return null;
  }
  for (let index = state.deletionOrder.length - 1; index >= 0; index -= 1) {
    const kind = state.deletionOrder[index];
    if (kind === 'card') {
      const card = state.deletedCardHistory.at(-1)?.card;
      if (card) return { opId: -1, kind: 'card', targetId: card.id };
    } else if (kind === 'edge') {
      const edge = state.deletedEdgeHistory.at(-1)?.edge;
      if (edge) return { opId: -1, kind: 'edge', targetId: edge.id };
    } else if (kind === 'annotation') {
      const snap = findLatestHistoryAnnotationForDocument(
        state.deletedAnnotationHistory,
        targetDocumentId,
      );
      if (snap) {
        return {
          opId: -1,
          kind: 'annotation',
          targetId: snap.annotation.id,
          documentId: snap.annotation.documentId,
        };
      }
    }
  }
  const fallbackAnn = findLatestHistoryAnnotationForDocument(
    state.deletedAnnotationHistory,
    targetDocumentId,
  );
  if (fallbackAnn) {
    return {
      opId: -1,
      kind: 'annotation',
      targetId: fallbackAnn.annotation.id,
      documentId: fallbackAnn.annotation.documentId,
    };
  }
  const fallbackCard = state.deletedCardHistory.at(-1)?.card;
  if (fallbackCard) return { opId: -1, kind: 'card', targetId: fallbackCard.id };
  const fallbackEdge = state.deletedEdgeHistory.at(-1)?.edge;
  if (fallbackEdge) return { opId: -1, kind: 'edge', targetId: fallbackEdge.id };
  return null;
}

/** Referentially stable primitive selector for the latest undoable deletion kind (#186, #253). */
export function selectLatestUndoableDeletionKind(
  state: Pick<
    StudySyncState,
    | 'activeDocumentId'
    | 'undoableDeletions'
    | 'deletedCardHistory'
    | 'deletedEdgeHistory'
    | 'deletedAnnotationHistory'
    | 'deletionOrder'
  >,
  documentId: string | null | undefined = state.activeDocumentId,
): DeletionKind | null {
  return selectLatestUndoableDeletion(state, documentId)?.kind ?? null;
}

/**
 * Latest undoable highlight/annotation deletion for `documentId` (defaulting to
 * the active tab), even when a newer card deletion sits above it in
 * `undoableDeletions`. Powers the reader's dedicated Highlights & Notes Undo
 * button so readers can restore a highlight in the current document without
 * undoing a newer card deletion or touching another document (#186, #253).
 */
export function selectLatestUndoableAnnotationDeletion(
  state: Pick<
    StudySyncState,
    'activeDocumentId' | 'undoableDeletions' | 'deletedAnnotationHistory'
  >,
  documentId: string | null | undefined = state.activeDocumentId,
): UndoableDeletion | null {
  const targetDocumentId = documentId === undefined ? state.activeDocumentId : documentId;
  if (targetDocumentId === null) return null;
  if (state.undoableDeletions.length > 0) {
    for (let index = state.undoableDeletions.length - 1; index >= 0; index -= 1) {
      const entry = state.undoableDeletions[index];
      if (
        entry?.kind === 'annotation' &&
        resolveAnnotationDeletionDocumentId(entry, state.deletedAnnotationHistory) ===
          targetDocumentId
      ) {
        return entry;
      }
    }
    return null;
  }
  const fallback = findLatestHistoryAnnotationForDocument(
    state.deletedAnnotationHistory,
    targetDocumentId,
  );
  return fallback
    ? {
        opId: -1,
        kind: 'annotation',
        targetId: fallback.annotation.id,
        documentId: fallback.annotation.documentId,
      }
    : null;
}

/** Referentially stable boolean selector for the reader's highlight Undo button (#186, #253). */
export function selectHasUndoableAnnotationDeletion(
  state: Pick<
    StudySyncState,
    'activeDocumentId' | 'undoableDeletions' | 'deletedAnnotationHistory'
  >,
  documentId: string | null | undefined = state.activeDocumentId,
): boolean {
  return selectLatestUndoableAnnotationDeletion(state, documentId) !== null;
}

function removeUndoableDeletion(
  entries: readonly UndoableDeletion[],
  opId: number,
): UndoableDeletion[] {
  return entries.filter((entry) => entry.opId !== opId);
}

/**
 * Re-inserts a rolled-back deletion at its original chronological position by
 * `opId`, so a failed restore of an older deletion never jumps ahead of newer
 * deletions made while the restore was in flight (#186).
 */
function insertUndoableDeletionByOpId(
  entries: readonly UndoableDeletion[],
  entry: UndoableDeletion,
): UndoableDeletion[] {
  if (entries.some((candidate) => candidate.opId === entry.opId)) {
    return [...entries];
  }
  const index = entries.findIndex((candidate) => candidate.opId > entry.opId);
  if (index === -1) return [...entries, entry];
  return [...entries.slice(0, index), entry, ...entries.slice(index)];
}

function insertHistoryByOpId<T extends { opId?: number }>(entries: readonly T[], entry: T): T[] {
  const opId = entry.opId;
  if (opId === undefined) return [...entries, entry];
  if (entries.some((candidate) => candidate.opId === opId)) {
    return [...entries];
  }
  const index = entries.findIndex(
    (candidate) => candidate.opId !== undefined && candidate.opId > opId,
  );
  if (index === -1) return [...entries, entry];
  return [...entries.slice(0, index), entry, ...entries.slice(index)];
}

function withoutLastDeletion(order: readonly DeletionKind[], kind: DeletionKind): DeletionKind[] {
  const index = order.lastIndexOf(kind);
  if (index === -1) return [...order];
  return [...order.slice(0, index), ...order.slice(index + 1)];
}

function buildEffectiveNodeSizes(
  nodes: readonly MindMapNode[],
  cards: readonly NoteCard[],
  annotations: readonly Annotation[],
  nodeSizes: Readonly<Record<string, NodeSize>>,
): Record<string, NodeSize> {
  const effectiveSizes: Record<string, NodeSize> = { ...nodeSizes };
  const captureAnnotationIds = new Set(
    annotations
      .filter((annotation) => annotation.excerptImagePath !== null)
      .map((annotation) => annotation.id),
  );
  const cardsById = new Map(cards.map((card) => [card.id, card]));
  for (const node of nodes) {
    const card = cardsById.get(node.cardId);
    if (!card) continue;
    const hasCapture = card.annotationIds.some((id) => captureAnnotationIds.has(id));
    const estimated = estimateCardSize({
      hasCapture,
      hasNotes: card.markdownNotes.trim() !== '',
      hasTags: card.tags.length > 0,
    });
    const measured = effectiveSizes[node.id];
    if (!measured) {
      effectiveSizes[node.id] = estimated;
    } else if (hasCapture) {
      effectiveSizes[node.id] = {
        width: Math.max(measured.width, estimated.width),
        height: Math.max(measured.height, estimated.height),
      };
    }
  }
  return effectiveSizes;
}

/**
 * Reserves measured or content-estimated sizes for every existing card so a new
 * excerpt never lands on top of an unmeasured card or an unloaded capture (#128).
 */
function computeNextCardPosition(
  nodes: readonly MindMapNode[],
  cards: readonly NoteCard[],
  annotations: readonly Annotation[],
  nodeSizes: Readonly<Record<string, NodeSize>>,
  parentNodeId: string | null,
  newSize: NodeSize,
) {
  const effectiveSizes = buildEffectiveNodeSizes(nodes, cards, annotations, nodeSizes);
  return nextNodePosition(nodes, parentNodeId, {
    nodeSizes: effectiveSizes,
    newSize,
  });
}

function computeNonOverlappingPositionNear(
  nodes: readonly MindMapNode[],
  cards: readonly NoteCard[],
  annotations: readonly Annotation[],
  nodeSizes: Readonly<Record<string, NodeSize>>,
  preferred: { x: number; y: number },
  newSize: NodeSize,
) {
  const effectiveSizes = buildEffectiveNodeSizes(nodes, cards, annotations, nodeSizes);
  return resolveNonOverlappingPosition(nodes, preferred, {
    nodeSizes: effectiveSizes,
    newSize,
  });
}

/**
 * The bi-directional bus between the Reader and the MindMap. Neither side knows
 * the other exists: readers publish selections and consume jump requests, the
 * canvas publishes jumps and renders the excerpts that selections become.
 */
export function createStudySyncStore(backend: StudyBackend) {
  let jumpNonce = 0;
  let revealNonce = 0;
  let inspectNonce = 0;
  let preferencesSaveSeq = 0;
  let preferencesWriteChain: Promise<void> = Promise.resolve();

  return create<StudySyncState>((rawSet, get) => {
    let activeDocumentEpoch = 0;
    const set = (
      partial:
        | StudySyncState
        | Partial<StudySyncState>
        | ((state: StudySyncState) => StudySyncState | Partial<StudySyncState>),
    ) => {
      const prevActiveId = get()?.activeDocumentId;
      rawSet(partial);
      if (get()?.activeDocumentId !== prevActiveId) {
        activeDocumentEpoch += 1;
      }
    };
    interface PendingAnnotationDelete {
      promise: Promise<void>;
      /** Latest annotation snapshot for rollback if `deleteAnnotation` fails after queued edits (#125). */
      snapshot: Annotation;
    }

    /**
     * Deletes still on their way to the backend, by annotation id. Undo waits for
     * one, so a quick ⌘Z cannot reach the backend before the delete it undoes.
     */
    const pendingDeletes = new Map<string, PendingAnnotationDelete>();
    /**
     * Per-`(documentId, locationKey, sourceFileHash)` FIFO write queue for bookmarks (#181).
     * Serializes create, delete, and restore for the same versioned location so backend
     * commit order and frontend store state never diverge even under delayed requests.
     */
    const bookmarkWriteQueues = new Map<string, Promise<void>>();
    const deletedBookmarkVersionKeyById = new Map<string, string>();
    const pendingBookmarkDeleteCountById = new Map<string, number>();
    const latestBookmarkSnapshotById = new Map<string, Bookmark>();
    const bookmarkVersionKey = (
      documentId: string,
      anchor: Bookmark['anchor'],
      sourceFileHash: string | null | undefined,
    ) => `${documentId}\0${bookmarkLocationKey(anchor)}\0${sourceFileHash ?? ''}`;
    const enqueueBookmarkWrite = <T>(versionKey: string, run: () => Promise<T>): Promise<T> => {
      const previous = bookmarkWriteQueues.get(versionKey) ?? Promise.resolve();
      const next = previous.then(run, run);
      const settled = next.then(
        () => undefined,
        () => undefined,
      );
      bookmarkWriteQueues.set(versionKey, settled);
      void settled.finally(() => {
        if (bookmarkWriteQueues.get(versionKey) === settled) {
          bookmarkWriteQueues.delete(versionKey);
        }
      });
      return next;
    };
    const stripIdFromVerificationReport = (
      verifications: Record<string, DocumentAnchorVerificationReport>,
      documentId: string,
      kind: 'annotation' | 'bookmark',
      targetId: string,
    ): Record<string, DocumentAnchorVerificationReport> => {
      const report = verifications[documentId];
      if (!report) return verifications;
      if (kind === 'annotation') {
        const hasMismatched = report.mismatchedAnnotationIds.includes(targetId);
        const hasMatched = report.matchedAnnotationIds.includes(targetId);
        if (!hasMismatched && !hasMatched) return verifications;
        return {
          ...verifications,
          [documentId]: {
            ...report,
            mismatchedAnnotationIds: report.mismatchedAnnotationIds.filter((id) => id !== targetId),
            matchedAnnotationIds: report.matchedAnnotationIds.filter((id) => id !== targetId),
          },
        };
      }
      const hasMismatched = report.mismatchedBookmarkIds.includes(targetId);
      const hasMatched = report.matchedBookmarkIds.includes(targetId);
      if (!hasMismatched && !hasMatched) return verifications;
      return {
        ...verifications,
        [documentId]: {
          ...report,
          mismatchedBookmarkIds: report.mismatchedBookmarkIds.filter((id) => id !== targetId),
          matchedBookmarkIds: report.matchedBookmarkIds.filter((id) => id !== targetId),
        },
      };
    };
    /** Monotonic operation IDs for `undoableDeletions` across annotations and cards (#186). */
    let deletionOpSeq = 0;
    interface CardDeleteOp {
      opId: number;
      cardId: string;
      status: 'pending' | 'deleted' | 'failed' | 'noop';
      snapshot: DeletedCardSnapshot | null;
      claimedByUndo: boolean;
    }
    /** Active or queued card-delete operations keyed by `opId` (#186). */
    const cardDeleteOps = new Map<number, CardDeleteOp>();
    interface EdgeDeleteOp {
      opId: number;
      edgeId: string;
      status: 'pending' | 'deleted' | 'failed' | 'noop';
      snapshot: DeletedEdgeSnapshot | null;
      claimedByUndo: boolean;
    }
    /** Active or queued edge-delete operations keyed by `opId` (#183). */
    const edgeDeleteOps = new Map<number, EdgeDeleteOp>();
    /** In-flight `updateDocumentCursor` writes, by document id. */
    const pendingCursorWrites = new Map<string, Set<Promise<void>>>();
    /** Active mounted `<StudyWorkspace>` hosts so launch can coordinate TXT verification (#218). */
    let mountedWorkspaceCount = 0;
    /** Restored TXT tabs whose initial launch verification is deferred to `openTextWindowSession` (#218). */
    const pendingTxtLaunchVerifications = new Set<string>();
    /** Active mounted `<Viewer>` counts, registered by sibling `<UnmountSentinel>`. */
    const mountedViewerCounts = new Map<string, number>();
    /** Waiters resolved when the last mounted viewer for a document unmounts. */
    const viewerUnmountWaiters = new Map<string, Set<() => void>>();
    /** Reference-counted reopen locks, by document id. */
    const documentLockCounts = new Map<string, number>();
    /**
     * Monotonic counter incremented whenever a lock is acquired for a document.
     * In-flight async requests capture the epoch before awaiting backend I/O so
     * a response that started before a close-and-apply cycle cannot overwrite
     * refreshed state after the lock is released.
     */
    const documentLockEpochs = new Map<string, number>();
    /** Monotonic per-document sequence numbers for `refreshDocument`, `closeDocument`, and `refreshBookmarks`. */
    const documentRefreshSeqs = new Map<string, number>();
    const documentCloseSeqs = new Map<string, number>();
    const bookmarkRefreshSeqs = new Map<string, number>();
    /** Monotonic per-document sequence numbers for `reportDocumentTitle` and source relinks. */
    const documentTitleSeqs = new Map<string, number>();
    /** Monotonic per-document counter incremented whenever a content-changing relink commits (#125). */
    const documentContentEpochs = new Map<string, number>();
    interface PendingAnnotationUpdate {
      /** Resolves once every update queued up to this entry settles (never rejects). */
      settled: Promise<void>;
      /** Sequence number of the latest note write (`patch.note !== null`) in this active chain (#124). */
      noteSeq: number | null;
    }

    interface LatestNoteWrite {
      /** Monotonic sequence incremented for every `updateAnnotation` call with `patch.note !== null`. */
      seq: number;
      /** Resolves to `true` when persisted, `false` when the write failed. */
      result: Promise<boolean>;
      /** True once this note write has settled (succeeded or failed). */
      settled: boolean;
    }

    /** Per-annotation FIFO tail promises so `updateAnnotation` patches commit strictly in order (#125). */
    const pendingAnnotationUpdates = new Map<string, PendingAnnotationUpdate>();
    /**
     * Retains the latest note-write outcome per annotation even after `pendingAnnotationUpdates`
     * clears so a queued `excerptAnnotation` still sees a note save that failed while waiting (#124).
     * Color/style-only updates (`patch.note === null`) never overwrite this record.
     */
    const latestNoteWrites = new Map<string, LatestNoteWrite>();
    let noteWriteSeq = 0;
    /**
     * Single FIFO queue serializing all card-graph mutations (own card creation,
     * selection/annotation excerpts, card deletion, and card undo) across both
     * backend writes and store commits so parent/child links and placements never
     * diverge from the backend graph (#124, #186).
     */
    let cardGraphQueue: Promise<void> = Promise.resolve();
    const enqueueCardGraphOp = <T>(work: () => Promise<T>): Promise<T> => {
      const next = cardGraphQueue.then(work, work);
      cardGraphQueue = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    };
    let activeSelectionExcerpt = false;

    const nextDocumentTitleSeq = (documentId: string): number => {
      const next = (documentTitleSeqs.get(documentId) ?? 0) + 1;
      documentTitleSeqs.set(documentId, next);
      return next;
    };

    interface DocumentContentVersion {
      fileHash: string | null;
      epoch: number;
    }

    const getDocumentVersion = (documentId: string): DocumentContentVersion => ({
      fileHash: get().documents.find((doc) => doc.id === documentId)?.fileHash ?? null,
      epoch: documentContentEpochs.get(documentId) ?? 0,
    });

    const hasStateDocumentContentChanged = (
      state: Pick<StudySyncState, 'documents'>,
      documentId: string,
      atStart: DocumentContentVersion,
    ): boolean => {
      const fileHash = state.documents.find((doc) => doc.id === documentId)?.fileHash ?? null;
      const epoch = documentContentEpochs.get(documentId) ?? 0;
      return epoch !== atStart.epoch || fileHash !== atStart.fileHash;
    };

    const hasDocumentContentChanged = (
      documentId: string,
      atStart: DocumentContentVersion,
    ): boolean => hasStateDocumentContentChanged(get(), documentId, atStart);

    /**
     * When a content-changing relink completed while an annotation write was in flight,
     * prefer the backend's current annotation row so stale `locationLabel` snapshots never
     * reappear in UI state (#125). Returns the verified document version alongside the
     * annotation so the final `set(...)` callback can re-check synchronously against any
     * relink that landed during the `await` microtask boundary.
     */
    const reconcileAnnotationWithBackend = async (
      notebookId: string,
      annotation: Annotation,
      documentId: string,
      versionAtStart: DocumentContentVersion,
    ): Promise<{ annotation: Annotation; version: DocumentContentVersion }> => {
      if (!hasDocumentContentChanged(documentId, versionAtStart)) {
        return { annotation, version: versionAtStart };
      }
      for (;;) {
        const versionBeforeLoad = getDocumentVersion(documentId);
        let resolved: Annotation;
        try {
          const graph = await backend.loadNotebookGraph(notebookId);
          const current = graph.annotations.find((candidate) => candidate.id === annotation.id);
          resolved = {
            ...annotation,
            locationLabel: current ? (current.locationLabel ?? null) : null,
          };
        } catch {
          resolved = { ...annotation, locationLabel: null };
        }
        if (!hasDocumentContentChanged(documentId, versionBeforeLoad)) {
          return { annotation: resolved, version: versionBeforeLoad };
        }
      }
    };

    const resolveAnnotationForState = (
      state: Pick<StudySyncState, 'documents'>,
      reconciled: { annotation: Annotation; version: DocumentContentVersion },
    ): { annotation: Annotation; stale: boolean } => {
      if (
        hasStateDocumentContentChanged(state, reconciled.annotation.documentId, reconciled.version)
      ) {
        return { annotation: { ...reconciled.annotation, locationLabel: null }, stale: true };
      }
      return { annotation: reconciled.annotation, stale: false };
    };

    const refreshAnnotationLocationFromBackend = async (
      notebookId: string,
      annotationId: string,
      documentId: string,
    ): Promise<Annotation | null> => {
      let latest: Annotation | null = null;
      for (;;) {
        const versionBeforeLoad = getDocumentVersion(documentId);
        let fetched: Annotation | null;
        try {
          const graph = await backend.loadNotebookGraph(notebookId);
          fetched = graph.annotations.find((candidate) => candidate.id === annotationId) ?? null;
        } catch {
          return null;
        }
        if (!fetched) return null;
        let stale = false;
        let present = false;
        set((state) => {
          const current = state.annotations.find((candidate) => candidate.id === annotationId);
          const pendingDelete = pendingDeletes.get(annotationId);
          if (!current) {
            if (pendingDelete) {
              stale = hasStateDocumentContentChanged(state, documentId, versionBeforeLoad);
              const nextLocationLabel = stale ? null : (fetched.locationLabel ?? null);
              pendingDelete.snapshot =
                pendingDelete.snapshot.locationLabel === nextLocationLabel
                  ? pendingDelete.snapshot
                  : { ...pendingDelete.snapshot, locationLabel: nextLocationLabel };
              latest = pendingDelete.snapshot;
              present = true;
            }
            return state;
          }
          present = true;
          stale = hasStateDocumentContentChanged(state, documentId, versionBeforeLoad);
          const nextLocationLabel = stale ? null : (fetched.locationLabel ?? null);
          // Merge only `locationLabel` onto the live row so newer user edits (note, color,
          // style) saved while this refresh was in flight are never rolled back (#125).
          const merged: Annotation =
            current.locationLabel === nextLocationLabel
              ? current
              : { ...current, locationLabel: nextLocationLabel };
          latest = merged;
          if (merged === current) return state;
          return {
            annotations: state.annotations.map((candidate) =>
              candidate.id === annotationId ? merged : candidate,
            ),
          };
        });
        if (!present || !stale) return latest;
      }
    };

    const isDocumentLocked = (documentId: string): boolean =>
      (documentLockCounts.get(documentId) ?? 0) > 0;

    const getDocumentLockEpoch = (documentId: string): number =>
      documentLockEpochs.get(documentId) ?? 0;

    const getDocumentRefreshSeq = (documentId: string): number =>
      documentRefreshSeqs.get(documentId) ?? 0;

    const nextDocumentRefreshSeq = (documentId: string): number => {
      const next = getDocumentRefreshSeq(documentId) + 1;
      documentRefreshSeqs.set(documentId, next);
      return next;
    };

    const getDocumentCloseSeq = (documentId: string): number =>
      documentCloseSeqs.get(documentId) ?? 0;

    const nextDocumentCloseSeq = (documentId: string): number => {
      const next = getDocumentCloseSeq(documentId) + 1;
      documentCloseSeqs.set(documentId, next);
      return next;
    };

    // Native file picking/hashing runs before DB commit, so initiation order does not
    // equal commit order and cancelled/failed ops can still race. Track per-document
    // sequences and active overlapping ops, then re-read authoritative Recent fields
    // from the DB whenever operations overlap before draining.
    let recentOpCounter = 0;
    const recentDocSeq = new Map<string, number>();
    const recentActiveOps = new Map<string, number>();
    const recentNeedsReconcile = new Set<string>();

    const bumpRecentDocSeq = (documentId: string): number => {
      const next = ++recentOpCounter;
      recentDocSeq.set(documentId, next);
      return next;
    };

    const pickRecentFields = (
      document: StudyDocument,
    ): Pick<StudyDocument, 'lastOpenedAt' | 'hiddenFromRecentAt'> => ({
      lastOpenedAt: document.lastOpenedAt ?? null,
      hiddenFromRecentAt: document.hiddenFromRecentAt ?? null,
    });

    const reconcileDocumentRecentState = async (documentIds: readonly string[]): Promise<void> => {
      const targets = [...new Set(documentIds)].filter(
        (id) =>
          recentNeedsReconcile.has(id) &&
          (recentActiveOps.get(id) ?? 0) === 0 &&
          !isDocumentLocked(id),
      );
      if (targets.length === 0) return;

      const readSeqs = new Map<string, number>();
      for (const id of targets) {
        readSeqs.set(id, bumpRecentDocSeq(id));
      }

      let allDocuments: StudyDocument[];
      try {
        allDocuments = await backend.listDocuments();
      } catch {
        // Leave `recentNeedsReconcile` dirty without clobbering any primary error banner.
        return;
      }

      const byId = new Map(allDocuments.map((doc) => [doc.id, doc]));
      const patches = new Map<string, Pick<StudyDocument, 'lastOpenedAt' | 'hiddenFromRecentAt'>>();
      for (const id of targets) {
        if (
          (recentActiveOps.get(id) ?? 0) !== 0 ||
          isDocumentLocked(id) ||
          recentDocSeq.get(id) !== readSeqs.get(id)
        ) {
          continue;
        }
        recentNeedsReconcile.delete(id);
        const authoritative = byId.get(id);
        if (authoritative) {
          patches.set(id, pickRecentFields(authoritative));
        }
      }

      if (patches.size === 0) return;
      set((state) => ({
        documents: state.documents.map((doc) => {
          const patch = patches.get(doc.id);
          return patch ? { ...doc, ...patch } : doc;
        }),
      }));
    };

    const beginRecentOp = (documentId: string) => {
      const activeBefore = recentActiveOps.get(documentId) ?? 0;
      const hadOverlap = activeBefore > 0 || recentNeedsReconcile.has(documentId);
      if (hadOverlap) {
        recentNeedsReconcile.add(documentId);
      }
      recentActiveOps.set(documentId, activeBefore + 1);
      const startSeq = bumpRecentDocSeq(documentId);
      let finished = false;

      const isUncontested = (): boolean =>
        !hadOverlap &&
        !recentNeedsReconcile.has(documentId) &&
        (recentActiveOps.get(documentId) ?? 0) === 1 &&
        recentDocSeq.get(documentId) === startSeq;

      const markOverlapIfNeeded = (): void => {
        if (!isUncontested()) {
          recentNeedsReconcile.add(documentId);
        }
      };

      const finish = async (): Promise<void> => {
        if (finished) return;
        finished = true;
        const remaining = (recentActiveOps.get(documentId) ?? 1) - 1;
        if (remaining <= 0) {
          recentActiveOps.delete(documentId);
        } else {
          recentActiveOps.set(documentId, remaining);
        }
        if (remaining <= 0 && recentNeedsReconcile.has(documentId)) {
          await reconcileDocumentRecentState([documentId]);
        }
      };

      return { isUncontested, markOverlapIfNeeded, finish };
    };

    const acquireLock = (documentId: string): (() => void) => {
      documentLockEpochs.set(documentId, getDocumentLockEpoch(documentId) + 1);
      const nextCount = (documentLockCounts.get(documentId) ?? 0) + 1;
      documentLockCounts.set(documentId, nextCount);
      if (nextCount === 1) {
        set((state) =>
          state.lockedDocumentIds.includes(documentId)
            ? state
            : { lockedDocumentIds: [...state.lockedDocumentIds, documentId] },
        );
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const current = documentLockCounts.get(documentId) ?? 0;
        if (current <= 1) {
          documentLockCounts.delete(documentId);
          set((state) =>
            state.lockedDocumentIds.includes(documentId)
              ? { lockedDocumentIds: state.lockedDocumentIds.filter((id) => id !== documentId) }
              : state,
          );
          if (
            recentNeedsReconcile.has(documentId) &&
            (recentActiveOps.get(documentId) ?? 0) === 0
          ) {
            void reconcileDocumentRecentState([documentId]);
          }
        } else {
          documentLockCounts.set(documentId, current - 1);
        }
      };
    };

    const guarded = async (write: () => Promise<void>, rollback?: () => void) => {
      try {
        await write();
      } catch (error) {
        rollback?.();
        set({ error: describeError(error) });
      }
    };

    const persistSession = () => {
      const { openDocumentIds, activeDocumentId, immersive, paneLayout } = get();
      void guarded(async () => {
        await backend.saveWorkspaceSession({
          openDocumentIds,
          activeDocumentId,
          immersive,
          paneLayout,
        });
      });
    };

    const removedDocumentIds = new Set<string>();
    const sourceVerifySeqs = new Map<string, number>();
    const nextSourceVerifySeq = (documentId: string): number => {
      const next = (sourceVerifySeqs.get(documentId) ?? 0) + 1;
      sourceVerifySeqs.set(documentId, next);
      return next;
    };

    interface InFlightSourceVerification {
      filePath: string;
      fileHash: string;
      lockEpoch: number;
      promise: Promise<DocumentSourceStatus | null>;
      failure?: { error: unknown };
    }
    const inFlightSourceVerifications = new Map<string, InFlightSourceVerification>();

    interface InFlightTextWindowOpen {
      filePath: string;
      fileHash: string;
      lockEpoch: number;
      promise: Promise<TextWindowSessionInfo | null>;
    }
    const inFlightTextWindowOpens = new Map<string, InFlightTextWindowOpen>();

    type TxtWindowProbeOutcome =
      | { kind: 'windowed-ok'; status: DocumentSourceStatus }
      | { kind: 'needs-verify' }
      | { kind: 'superseded' };

    interface PendingTxtWindowProbe {
      filePath: string;
      fileHash: string;
      lockEpoch: number;
      promise: Promise<TxtWindowProbeOutcome>;
      settle: (outcome: TxtWindowProbeOutcome) => void;
    }
    const pendingTxtWindowProbes = new Map<string, PendingTxtWindowProbe>();

    const registerPendingTxtWindowProbe = (
      documentId: string,
      filePath: string,
      fileHash: string,
      lockEpoch: number,
    ): PendingTxtWindowProbe => {
      const existing = pendingTxtWindowProbes.get(documentId);
      if (existing) {
        existing.settle({ kind: 'superseded' });
      }
      let settleFn!: (outcome: TxtWindowProbeOutcome) => void;
      let isSettled = false;
      const promise = new Promise<TxtWindowProbeOutcome>((resolve) => {
        settleFn = (outcome) => {
          if (isSettled) return;
          isSettled = true;
          resolve(outcome);
        };
      });
      const probe: PendingTxtWindowProbe = {
        filePath,
        fileHash,
        lockEpoch,
        promise,
        settle: settleFn,
      };
      pendingTxtWindowProbes.set(documentId, probe);
      return probe;
    };

    const settlePendingTxtWindowProbe = (
      documentId: string,
      outcome: TxtWindowProbeOutcome,
      expectedProbe?: PendingTxtWindowProbe,
    ): void => {
      const current = pendingTxtWindowProbes.get(documentId);
      if (!current) return;
      if (expectedProbe && current !== expectedProbe) return;
      pendingTxtWindowProbes.delete(documentId);
      current.settle(outcome);
    };

    const isSourceVerificationBlocking = (documentId: string): boolean => {
      const verification = get().documentSourceVerifications[documentId];
      return verification !== undefined && verification.phase !== 'verified';
    };

    const runDocumentSourceVerification = async (
      documentId: string,
      options: { surfaceError: boolean },
    ): Promise<DocumentSourceStatus | null> => {
      if (removedDocumentIds.has(documentId)) return null;
      const doc = get().documents.find((candidate) => candidate.id === documentId);
      if (!doc) return null;
      const lockEpoch = getDocumentLockEpoch(documentId);

      // Wait on a registered restored-TXT window probe before issuing a separate
      // `verifyDocumentSource` call so jumps/switches that arrive before `<TxtViewer>`
      // mounts still share the single windowed-TXT indexing pass (or coalesce onto
      // one normal verify when the probe returns small/null/error, #218).
      const pendingProbe = pendingTxtWindowProbes.get(documentId);
      if (
        pendingProbe &&
        pendingProbe.filePath === doc.filePath &&
        pendingProbe.fileHash === doc.fileHash &&
        pendingProbe.lockEpoch === lockEpoch
      ) {
        const probeOutcome = await pendingProbe.promise;
        if (removedDocumentIds.has(documentId) || isDocumentLocked(documentId)) return null;
        const afterProbeDoc = get().documents.find((candidate) => candidate.id === documentId);
        if (!afterProbeDoc) return null;
        const sameVersionAfterProbe =
          afterProbeDoc.filePath === doc.filePath &&
          afterProbeDoc.fileHash === doc.fileHash &&
          getDocumentLockEpoch(documentId) === lockEpoch;
        if (probeOutcome.kind === 'windowed-ok') {
          if (sameVersionAfterProbe) {
            return probeOutcome.status;
          }
          // The document changed versions while waiting; fall through to verify the new version.
        } else if (probeOutcome.kind === 'superseded') {
          if (sameVersionAfterProbe && !get().openDocumentIds.includes(documentId)) {
            return null;
          }
          if (
            sameVersionAfterProbe &&
            get().documentSourceVerifications[documentId]?.phase === 'verified'
          ) {
            return get().documentSourceStatuses[documentId] ?? null;
          }
        }
      }

      // Prefer an active windowed-TXT indexing pass for the same document version
      // instead of starting a second full-file SHA-256 pass on switch/jump (#218).
      const activeWindowOpen = inFlightTextWindowOpens.get(documentId);
      if (
        activeWindowOpen &&
        activeWindowOpen.filePath === doc.filePath &&
        activeWindowOpen.fileHash === doc.fileHash &&
        activeWindowOpen.lockEpoch === lockEpoch
      ) {
        try {
          const info = await activeWindowOpen.promise;
          if (info) {
            const currentDoc = get().documents.find((candidate) => candidate.id === documentId);
            const currentStatus = get().documentSourceStatuses[documentId];
            if (
              currentDoc &&
              currentDoc.filePath === doc.filePath &&
              currentDoc.fileHash === doc.fileHash &&
              getDocumentLockEpoch(documentId) === lockEpoch &&
              currentStatus?.state === 'ok'
            ) {
              return currentStatus;
            }
          }
        } catch {
          // Window open failed or was cancelled; fall through to verify or join retry.
        }
      }

      if (removedDocumentIds.has(documentId)) return null;
      const currentDoc = get().documents.find((candidate) => candidate.id === documentId);
      if (!currentDoc) return null;
      const currentLockEpoch = getDocumentLockEpoch(documentId);

      // Coalesce overlapping verifications for the same document version (#218).
      const existing = inFlightSourceVerifications.get(documentId);
      if (
        existing &&
        existing.filePath === currentDoc.filePath &&
        existing.fileHash === currentDoc.fileHash &&
        existing.lockEpoch === currentLockEpoch
      ) {
        return existing.promise;
      }

      pendingTxtLaunchVerifications.delete(documentId);
      if (get().documentSourceVerifications[documentId]?.phase === 'error') {
        set((state) => ({
          documentSourceVerifications: {
            ...state.documentSourceVerifications,
            [documentId]: { phase: 'pending', allowWindowedTxtBootstrap: false },
          },
        }));
      }

      const verifySeq = nextSourceVerifySeq(documentId);
      const isCurrent = () => {
        if (
          removedDocumentIds.has(documentId) ||
          isDocumentLocked(documentId) ||
          getDocumentLockEpoch(documentId) !== currentLockEpoch ||
          sourceVerifySeqs.get(documentId) !== verifySeq
        ) {
          return false;
        }
        const liveDoc = get().documents.find((candidate) => candidate.id === documentId);
        return (
          liveDoc !== undefined &&
          liveDoc.filePath === currentDoc.filePath &&
          liveDoc.fileHash === currentDoc.fileHash
        );
      };

      const recordFailureIfUnverified = (error: unknown) => {
        if (!isCurrent()) return;
        const currentVerification = get().documentSourceVerifications[documentId];
        if (currentVerification && currentVerification.phase !== 'verified') {
          set((state) => ({
            documentSourceVerifications: {
              ...state.documentSourceVerifications,
              [documentId]: { phase: 'error', message: describeError(error) },
            },
          }));
        }
      };

      const entry: InFlightSourceVerification = {
        filePath: currentDoc.filePath,
        fileHash: currentDoc.fileHash,
        lockEpoch: currentLockEpoch,
        promise: Promise.resolve(null),
      };
      const promise = (async (): Promise<DocumentSourceStatus | null> => {
        let status: DocumentSourceStatus | null = null;
        try {
          if (options.surfaceError) {
            await guarded(async () => {
              try {
                status = await backend.verifyDocumentSource(documentId);
              } catch (error) {
                entry.failure = { error };
                recordFailureIfUnverified(error);
                throw error;
              }
              if (!isCurrent()) {
                status = null;
                return;
              }
              if (status) {
                const resolved = status;
                set((state) => ({
                  documentSourceStatuses: {
                    ...state.documentSourceStatuses,
                    [documentId]: resolved,
                  },
                  documentSourceVerifications: {
                    ...state.documentSourceVerifications,
                    [documentId]: { phase: 'verified' },
                  },
                }));
              }
            });
          } else {
            try {
              const resolved = await backend.verifyDocumentSource(documentId);
              if (!isCurrent()) return null;
              status = resolved;
              set((state) => ({
                documentSourceStatuses: {
                  ...state.documentSourceStatuses,
                  [documentId]: resolved,
                },
                documentSourceVerifications: {
                  ...state.documentSourceVerifications,
                  [documentId]: { phase: 'verified' },
                },
              }));
            } catch (error) {
              entry.failure = { error };
              recordFailureIfUnverified(error);
              return null;
            }
          }
          return status;
        } finally {
          if (inFlightSourceVerifications.get(documentId) === entry) {
            inFlightSourceVerifications.delete(documentId);
          }
        }
      })();

      entry.promise = promise;
      inFlightSourceVerifications.set(documentId, entry);
      return promise;
    };

    interface PendingAuthoritativeOpen {
      documentId: string;
      lockEpoch: number;
      refreshSeq: number;
      closeSeq: number;
      recentSeqAtStart: number;
      recentActiveAtStart: number;
      activationEpochAtStart: number;
      activationBatch?: DropBatchMeta;
      nativeDropSeq?: number;
      order: number;
    }

    let pendingDetachedResync = false;
    let detachedResyncSeq = 0;
    let nextPendingOpenOrder = 0;
    const gatedDisplacedDocumentIds = new Set<string>();
    const pendingAuthoritativeOpens = new Map<string, PendingAuthoritativeOpen>();
    const markPendingDetachedResync = (): void => {
      pendingDetachedResync = true;
      detachedResyncSeq += 1;
    };
    const hasPendingDetachedOrOpenResync = (): boolean =>
      pendingDetachedResync || pendingAuthoritativeOpens.size > 0;

    const checkDocumentSource = (documentId: string): Promise<DocumentSourceStatus | null> => {
      if (hasPendingDetachedOrOpenResync()) {
        return resyncPendingDetachedDocuments().then(() =>
          runDocumentSourceVerification(documentId, { surfaceError: true }),
        );
      }
      return runDocumentSourceVerification(documentId, { surfaceError: true });
    };

    /**
     * Re-verifies a document's on-disk source without clearing the current
     * store `error` banner (used after a discarded relink/confirmation so the
     * recovery view reflects the file's latest state, #214, and for background
     * launch verification, #218).
     */
    const reverifyDocumentSourceSilently = (
      documentId: string,
    ): Promise<DocumentSourceStatus | null> =>
      runDocumentSourceVerification(documentId, { surfaceError: false });

    let dropFeedbackNonce = 0;
    let nextHtmlDropBatchSeq = 0;
    let latestAppliedHtmlDropSeq = 0;
    let latestActivatedHtmlDropSeq = 0;
    let nextFallbackNativeDropSeq = 0;
    let latestAppliedNativeDropSeq = 0;
    let latestActivatedNativeDropSeq = 0;
    const latestReceivedNativeDropSeqByDocId = new Map<string, number>();

    type DropBatchMeta = { source: 'html' | 'native'; seq: number };

    // Updates or clears drop feedback directly from the raw backend batch before
    // document reconciliation, so discarding a superseded document snapshot
    // never drops sequence advancement or misclassifies a partial drop (#130).
    const commitDropFeedback = (
      openedCount: number,
      dropErrors: readonly DroppedDocumentError[],
      dropBatch: DropBatchMeta,
    ): void => {
      const latestSeq =
        dropBatch.source === 'native' ? latestAppliedNativeDropSeq : latestAppliedHtmlDropSeq;
      if (dropBatch.seq <= latestSeq) return;
      if (dropBatch.source === 'native') {
        latestAppliedNativeDropSeq = dropBatch.seq;
      } else {
        latestAppliedHtmlDropSeq = dropBatch.seq;
      }
      const message = dropErrors.length > 0 ? formatDropErrors(dropErrors) : null;
      set({
        dropFeedback:
          message !== null
            ? {
                kind: openedCount > 0 ? 'partial' : 'error',
                message,
                nonce: ++dropFeedbackNonce,
              }
            : null,
      });
    };

    type KnownDocumentVerificationOutcome =
      | { kind: 'resolved'; status: DocumentSourceStatus; reused: boolean }
      | { kind: 'failed'; message: string };

    type CoalescedSourceVerification =
      | { kind: 'reused'; status: DocumentSourceStatus }
      | { kind: 'fresh'; status: DocumentSourceStatus; verifySeq: number | null }
      | { kind: 'stale' };

    const applyOpenedDocuments = (
      opened: readonly StudyDocument[],
      epochsAtStart?: ReadonlyMap<string, number>,
      seqsAtStart?: ReadonlyMap<string, number>,
      recentOverlappedIds?: ReadonlySet<string>,
      verificationOutcomes?: ReadonlyMap<string, KnownDocumentVerificationOutcome>,
      activationBatch?: DropBatchMeta,
      allowActivation = true,
      closeSeqsAtStart?: ReadonlyMap<string, number>,
    ): Set<string> => {
      const committedIds = new Set<string>();
      const verifiedCommittedIds = new Set<string>();
      const versionChangedIds = new Set<string>();
      let activatedInCommit = false;
      set((state) => {
        let documents = state.documents;
        let openDocumentIds = state.openDocumentIds;
        const documentSourceStatuses = { ...state.documentSourceStatuses };
        const documentSourceVerifications = { ...state.documentSourceVerifications };
        const relinkedNonceByDocumentId = { ...state.relinkedNonceByDocumentId };
        const unlockedOpened: StudyDocument[] = [];
        for (const document of opened) {
          if (removedDocumentIds.has(document.id)) {
            continue;
          }
          if (isDocumentLocked(document.id)) {
            if (!documents.some((d) => d.id === document.id)) {
              documents = [...documents, document];
            }
            continue;
          }
          const currentEpoch = getDocumentLockEpoch(document.id);
          if (
            epochsAtStart !== undefined &&
            currentEpoch !== (epochsAtStart.get(document.id) ?? 0)
          ) {
            // A close-and-apply lock was acquired (and possibly released) while this
            // open/drop request was in flight, invalidating the pre-lock snapshot.
            continue;
          }
          if (
            seqsAtStart !== undefined &&
            getDocumentRefreshSeq(document.id) !== (seqsAtStart.get(document.id) ?? 0)
          ) {
            // A newer open, drop, relink, or refresh superseded this response.
            continue;
          }
          if (
            closeSeqsAtStart !== undefined &&
            getDocumentCloseSeq(document.id) !== (closeSeqsAtStart.get(document.id) ?? 0)
          ) {
            // The user explicitly closed this tab while the open/drop was in flight (#234).
            continue;
          }
          const existing = documents.find((d) => d.id === document.id);
          const versionChanged =
            existing !== undefined &&
            (existing.filePath !== document.filePath ||
              existing.fileHash !== document.fileHash ||
              Boolean(existing.pathDetachedAt) !== Boolean(document.pathDetachedAt));
          if (
            existing !== undefined &&
            (existing.filePath !== document.filePath ||
              (Boolean(existing.pathDetachedAt) && !document.pathDetachedAt))
          ) {
            relinkedNonceByDocumentId[document.id] =
              (relinkedNonceByDocumentId[document.id] ?? 0) + 1;
          }
          let mergedDocument = document;
          if (existing !== undefined && existing.fileHash === document.fileHash) {
            // Re-opening or re-registering unchanged bytes does not alter cursor or progress.
            mergedDocument = {
              ...mergedDocument,
              lastCursorAnchor: existing.lastCursorAnchor,
              lastProgress: existing.lastProgress ?? null,
            };
          }
          if (recentOverlappedIds?.has(document.id)) {
            if (existing !== undefined) {
              mergedDocument = { ...mergedDocument, ...pickRecentFields(existing) };
            }
            recentNeedsReconcile.add(document.id);
          }
          bumpRecentDocSeq(document.id);
          documents = [...documents.filter((d) => d.id !== document.id), mergedDocument];
          if (!openDocumentIds.includes(document.id)) {
            openDocumentIds = [...openDocumentIds, document.id];
          }
          const outcome = verificationOutcomes?.get(document.id);
          if (outcome?.kind === 'resolved') {
            if (!outcome.reused || documentSourceStatuses[document.id] === undefined) {
              documentSourceStatuses[document.id] = outcome.status;
              documentSourceVerifications[document.id] = { phase: 'verified' };
              verifiedCommittedIds.add(document.id);
            }
          } else if (outcome?.kind === 'failed') {
            // Known document verification failed: never synthesize `ok`/`verified`
            // and never cancel an in-flight same-version verification (#218).
            if (versionChanged) {
              delete documentSourceStatuses[document.id];
              versionChangedIds.add(document.id);
            }
            const prevVerification = documentSourceVerifications[document.id];
            const prevStatus = documentSourceStatuses[document.id];
            if (
              versionChanged ||
              prevStatus === undefined ||
              (prevVerification !== undefined && prevVerification.phase !== 'verified')
            ) {
              documentSourceVerifications[document.id] = {
                phase: 'error',
                message: outcome.message,
              };
            }
          } else if (existing === undefined) {
            // Brand-new document freshly registered and hashed by the backend.
            documentSourceStatuses[document.id] = {
              documentId: document.id,
              state: 'ok',
              currentFileHash: document.fileHash,
              fileSizeBytes: null,
            };
            documentSourceVerifications[document.id] = { phase: 'verified' };
            verifiedCommittedIds.add(document.id);
          } else if (versionChanged) {
            // Known document changed version without a verification result: keep gated.
            delete documentSourceStatuses[document.id];
            documentSourceVerifications[document.id] = {
              phase: 'error',
              message: 'Could not verify source file',
            };
            versionChangedIds.add(document.id);
          }
          unlockedOpened.push(document);
          committedIds.add(document.id);
        }
        const lastOpened = unlockedOpened.at(-1);
        const latestActivatedSeq =
          activationBatch === undefined
            ? -1
            : activationBatch.source === 'native'
              ? latestActivatedNativeDropSeq
              : latestActivatedHtmlDropSeq;
        const canActivate =
          allowActivation &&
          lastOpened !== undefined &&
          (activationBatch === undefined || activationBatch.seq > latestActivatedSeq);
        if (canActivate) {
          activatedInCommit = true;
          if (activationBatch !== undefined) {
            if (activationBatch.source === 'native') {
              latestActivatedNativeDropSeq = activationBatch.seq;
            } else {
              latestActivatedHtmlDropSeq = activationBatch.seq;
            }
          }
        }
        return {
          documents,
          documentSourceStatuses,
          documentSourceVerifications,
          relinkedNonceByDocumentId,
          openDocumentIds,
          // Opening a file again takes it off the closed-tab stack.
          closedDocumentIds: state.closedDocumentIds.filter(
            (id) => !unlockedOpened.some((document) => document.id === id),
          ),
          activeDocumentId: canActivate ? lastOpened.id : state.activeDocumentId,
          selection: canActivate ? null : state.selection,
        };
      });
      if (activatedInCommit) {
        activeDocumentEpoch += 1;
      }
      for (const id of committedIds) {
        gatedDisplacedDocumentIds.delete(id);
        pendingAuthoritativeOpens.delete(id);
        nextDocumentRefreshSeq(id);
        if (verifiedCommittedIds.has(id) || versionChangedIds.has(id)) {
          pendingTxtLaunchVerifications.delete(id);
          settlePendingTxtWindowProbe(id, { kind: 'superseded' });
          inFlightSourceVerifications.delete(id);
          inFlightTextWindowOpens.delete(id);
          nextSourceVerifySeq(id);
        }
      }
      if (committedIds.size > 0) persistSession();
      return committedIds;
    };

    /**
     * Resolves a document's source verification status while respecting any
     * registered restored-TXT window probe, active windowed-TXT indexing pass,
     * or in-flight source verification for the same document version (#218).
     *
     * Distinguishes `reused` results (already published by their owning pass
     * under its own verification sequence) from `fresh` backend calls so
     * callers such as `reopenRecentDocument` never clobber a newer status or
     * advance `sourceVerifySeqs` when committing Recent metadata later.
     *
     * Throws on verification failure so callers preserve their exact error
     * handling; returns `{ kind: 'stale' }` when `isStale()` becomes true.
     */
    const verifyDocumentSourceCoalesced = async (
      documentId: string,
      targetDoc: StudyDocument,
      lockEpoch: number,
      isStale: () => boolean,
      options?: { reserveVerifySeq?: boolean },
    ): Promise<CoalescedSourceVerification> => {
      const matchesVersion = (entry: { filePath: string; fileHash: string; lockEpoch: number }) =>
        entry.filePath === targetDoc.filePath &&
        entry.fileHash === targetDoc.fileHash &&
        entry.lockEpoch === lockEpoch;

      const isSameLiveVersion = () => {
        const liveDoc = get().documents.find((candidate) => candidate.id === documentId);
        return (
          liveDoc !== undefined &&
          liveDoc.filePath === targetDoc.filePath &&
          liveDoc.fileHash === targetDoc.fileHash &&
          Boolean(liveDoc.pathDetachedAt) === Boolean(targetDoc.pathDetachedAt) &&
          getDocumentLockEpoch(documentId) === lockEpoch
        );
      };

      const pendingProbe = pendingTxtWindowProbes.get(documentId);
      if (pendingProbe && matchesVersion(pendingProbe)) {
        const probeOutcome = await pendingProbe.promise;
        if (isStale()) return { kind: 'stale' };
        if (probeOutcome.kind === 'windowed-ok' && isSameLiveVersion()) {
          return { kind: 'reused', status: probeOutcome.status };
        }
        if (
          probeOutcome.kind === 'superseded' &&
          isSameLiveVersion() &&
          get().documentSourceVerifications[documentId]?.phase === 'verified'
        ) {
          const verifiedStatus = get().documentSourceStatuses[documentId];
          if (verifiedStatus) return { kind: 'reused', status: verifiedStatus };
        }
      }

      if (isStale()) return { kind: 'stale' };
      const activeWindowOpen = inFlightTextWindowOpens.get(documentId);
      if (activeWindowOpen && matchesVersion(activeWindowOpen)) {
        try {
          const info = await activeWindowOpen.promise;
          if (isStale()) return { kind: 'stale' };
          if (info && isSameLiveVersion()) {
            const currentStatus = get().documentSourceStatuses[documentId];
            if (currentStatus?.state === 'ok') {
              return { kind: 'reused', status: currentStatus };
            }
          }
        } catch {
          if (isStale()) return { kind: 'stale' };
          // Window open failed or was cancelled; fall through to join any
          // verification it triggered or run a fresh verification.
        }
      }

      if (isStale()) return { kind: 'stale' };
      const existingInFlight = inFlightSourceVerifications.get(documentId);
      if (existingInFlight && matchesVersion(existingInFlight)) {
        const reused = await existingInFlight.promise;
        if (isStale()) return { kind: 'stale' };
        if (reused) return { kind: 'reused', status: reused };
        if (existingInFlight.failure) {
          throw existingInFlight.failure.error;
        }
        const verification = get().documentSourceVerifications[documentId];
        if (verification?.phase === 'error') {
          throw new Error(verification.message);
        }
      }

      if (isStale()) return { kind: 'stale' };
      const verifySeq = options?.reserveVerifySeq ? nextSourceVerifySeq(documentId) : null;
      const status = await backend.verifyDocumentSource(documentId);
      if (isStale()) return { kind: 'stale' };
      return { kind: 'fresh', status, verifySeq };
    };

    const verifyKnownOpenedDocuments = async (
      candidates: readonly StudyDocument[],
      knownIds: ReadonlySet<string>,
    ): Promise<Map<string, KnownDocumentVerificationOutcome>> => {
      const toVerify = candidates.filter(
        (doc) => knownIds.has(doc.id) && !isDocumentLocked(doc.id),
      );
      const outcomes = new Map<string, KnownDocumentVerificationOutcome>();
      if (toVerify.length === 0) return outcomes;
      await Promise.all(
        toVerify.map(async (doc) => {
          const lockEpoch = getDocumentLockEpoch(doc.id);
          try {
            const result = await verifyDocumentSourceCoalesced(
              doc.id,
              doc,
              lockEpoch,
              () =>
                removedDocumentIds.has(doc.id) ||
                isDocumentLocked(doc.id) ||
                getDocumentLockEpoch(doc.id) !== lockEpoch,
            );
            if (result.kind === 'reused') {
              outcomes.set(doc.id, { kind: 'resolved', status: result.status, reused: true });
            } else if (result.kind === 'fresh') {
              outcomes.set(doc.id, { kind: 'resolved', status: result.status, reused: false });
            }
          } catch (error) {
            outcomes.set(doc.id, { kind: 'failed', message: describeError(error) });
          }
        }),
      );
      return outcomes;
    };

    const collectRecentOverlappedIds = (
      docs: readonly StudyDocument[],
      recentSeqsAtStart?: ReadonlyMap<string, number>,
      recentActiveAtStart?: ReadonlyMap<string, number>,
    ): Set<string> => {
      const overlapped = new Set<string>();
      for (const doc of docs) {
        if (
          (recentActiveAtStart?.get(doc.id) ?? 0) > 0 ||
          (recentActiveOps.get(doc.id) ?? 0) > 0 ||
          (recentSeqsAtStart !== undefined &&
            (recentDocSeq.get(doc.id) ?? 0) !== (recentSeqsAtStart.get(doc.id) ?? 0)) ||
          recentNeedsReconcile.has(doc.id)
        ) {
          overlapped.add(doc.id);
        }
      }
      return overlapped;
    };

    interface DetachedSyncSnapshot {
      lockEpochs: Map<string, number>;
      refreshSeqs: Map<string, number>;
    }

    const captureDetachedSyncSnapshot = (): DetachedSyncSnapshot => ({
      lockEpochs: new Map(documentLockEpochs),
      refreshSeqs: new Map(documentRefreshSeqs),
    });

    /**
     * Syncs any documents that became detached in the database (for example,
     * when a previously detached document reclaims an occupied path on reopen
     * or relink, #234). Compares per-document `(lockEpoch, refreshSeq)` captured
     * BEFORE `listDocuments()` started so an older snapshot can never regress a
     * document that was subsequently re-opened or relinked elsewhere.
     */
    const syncAuthoritativeDetachedDocuments = (
      allDocuments: readonly StudyDocument[],
      snapshot: DetachedSyncSnapshot,
      excludeIds?: ReadonlySet<string>,
    ) => {
      const authoritativeById = new Map<string, StudyDocument>();
      for (const authDoc of allDocuments) {
        if (
          !excludeIds?.has(authDoc.id) &&
          !removedDocumentIds.has(authDoc.id) &&
          !isDocumentLocked(authDoc.id) &&
          getDocumentLockEpoch(authDoc.id) === (snapshot.lockEpochs.get(authDoc.id) ?? 0) &&
          getDocumentRefreshSeq(authDoc.id) === (snapshot.refreshSeqs.get(authDoc.id) ?? 0)
        ) {
          authoritativeById.set(authDoc.id, authDoc);
        }
      }
      if (authoritativeById.size === 0) return;
      const affectedDetachedIds: string[] = [];
      const affectedRestoredIds: string[] = [];
      set((state) => {
        let changed = false;
        const nextDocuments = state.documents.map((doc) => {
          const authDoc = authoritativeById.get(doc.id);
          if (!authDoc) return doc;
          if (authDoc.pathDetachedAt) {
            const statusIsMissing = state.documentSourceStatuses[doc.id]?.state === 'missing';
            const verificationIsDone =
              state.documentSourceVerifications[doc.id]?.phase === 'verified';
            if (
              doc.pathDetachedAt === authDoc.pathDetachedAt &&
              statusIsMissing &&
              verificationIsDone
            ) {
              return doc;
            }
            changed = true;
            affectedDetachedIds.push(doc.id);
            return { ...doc, pathDetachedAt: authDoc.pathDetachedAt };
          }
          if (gatedDisplacedDocumentIds.has(doc.id)) {
            changed = true;
            affectedRestoredIds.push(doc.id);
            return { ...doc, pathDetachedAt: null };
          }
          return doc;
        });
        if (!changed) return state;
        const nextSourceStatuses = { ...state.documentSourceStatuses };
        const nextSourceVerifications = { ...state.documentSourceVerifications };
        const nextPendingConflicts = { ...state.pendingRelinkLayoutConflicts };
        for (const id of affectedDetachedIds) {
          nextSourceStatuses[id] = {
            documentId: id,
            state: 'missing',
            currentFileHash: null,
            fileSizeBytes: null,
          };
          nextSourceVerifications[id] = { phase: 'verified' };
          delete nextPendingConflicts[id];
        }
        for (const id of affectedRestoredIds) {
          delete nextSourceVerifications[id];
        }
        return {
          documents: nextDocuments,
          documentSourceStatuses: nextSourceStatuses,
          documentSourceVerifications: nextSourceVerifications,
          pendingRelinkLayoutConflicts: nextPendingConflicts,
        };
      });
      for (const id of affectedDetachedIds) {
        gatedDisplacedDocumentIds.delete(id);
        nextDocumentRefreshSeq(id);
        nextSourceVerifySeq(id);
        pendingTxtLaunchVerifications.delete(id);
        settlePendingTxtWindowProbe(id, { kind: 'superseded' });
        inFlightSourceVerifications.delete(id);
        inFlightTextWindowOpens.delete(id);
      }
      for (const id of affectedRestoredIds) {
        gatedDisplacedDocumentIds.delete(id);
      }
    };

    /**
     * Blocks displaced documents (either explicitly reported by the backend
     * commit or still showing an active binding to a path just reclaimed by a
     * previously detached document) BEFORE waiting for source verification or
     * supplementary `listDocuments()` (`phase: 'pending'`), or after a
     * `listDocuments()` failure (`phase: 'error'`), so neither `<Viewer>` nor
     * `store.content` can read the reclaimed path's bytes while sync is
     * pending (#234).
     */
    const gateDisplacedCandidates = (
      reattachedDocs: readonly StudyDocument[],
      snapshot: DetachedSyncSnapshot,
      excludeIds: ReadonlySet<string> | undefined,
      mode: { phase: 'pending' } | { phase: 'error'; message: string },
      explicitDetachedIds?: readonly string[],
    ) => {
      const explicitDetachedSet =
        explicitDetachedIds && explicitDetachedIds.length > 0 ? new Set(explicitDetachedIds) : null;
      const gatedIds: string[] = [];
      if (reattachedDocs.length > 0 || explicitDetachedSet !== null) {
        set((state) => {
          const matchedIds: string[] = [];
          for (const doc of state.documents) {
            if (
              doc.pathDetachedAt ||
              excludeIds?.has(doc.id) ||
              removedDocumentIds.has(doc.id) ||
              isDocumentLocked(doc.id) ||
              getDocumentLockEpoch(doc.id) !== (snapshot.lockEpochs.get(doc.id) ?? 0) ||
              getDocumentRefreshSeq(doc.id) !== (snapshot.refreshSeqs.get(doc.id) ?? 0)
            ) {
              continue;
            }
            const displaced =
              (explicitDetachedSet?.has(doc.id) ?? false) ||
              reattachedDocs.some(
                (reattached) =>
                  reattached.id !== doc.id &&
                  reattached.format === doc.format &&
                  reattached.filePath === doc.filePath,
              );
            if (displaced) {
              matchedIds.push(doc.id);
            }
          }
          if (matchedIds.length === 0) {
            return mode.phase === 'error' ? { error: mode.message } : state;
          }
          gatedIds.push(...matchedIds);
          const nextSourceStatuses = { ...state.documentSourceStatuses };
          const nextSourceVerifications = { ...state.documentSourceVerifications };
          const nextPendingConflicts = { ...state.pendingRelinkLayoutConflicts };
          for (const id of matchedIds) {
            delete nextSourceStatuses[id];
            nextSourceVerifications[id] =
              mode.phase === 'pending'
                ? { phase: 'pending', allowWindowedTxtBootstrap: false }
                : { phase: 'error', message: mode.message };
            delete nextPendingConflicts[id];
          }
          return {
            ...(mode.phase === 'error' ? { error: mode.message } : {}),
            documentSourceStatuses: nextSourceStatuses,
            documentSourceVerifications: nextSourceVerifications,
            pendingRelinkLayoutConflicts: nextPendingConflicts,
          };
        });
      } else if (mode.phase === 'error') {
        set({ error: mode.message });
      }
      for (const id of gatedIds) {
        gatedDisplacedDocumentIds.add(id);
        nextSourceVerifySeq(id);
        pendingTxtLaunchVerifications.delete(id);
        settlePendingTxtWindowProbe(id, { kind: 'superseded' });
        inFlightSourceVerifications.delete(id);
        inFlightTextWindowOpens.delete(id);
      }
    };

    const isPendingAuthoritativeOpenLive = (intent: PendingAuthoritativeOpen): boolean => {
      if (removedDocumentIds.has(intent.documentId) || isDocumentLocked(intent.documentId)) {
        return false;
      }
      if (getDocumentLockEpoch(intent.documentId) !== intent.lockEpoch) {
        return false;
      }
      if (getDocumentRefreshSeq(intent.documentId) !== intent.refreshSeq) {
        return false;
      }
      if (getDocumentCloseSeq(intent.documentId) !== intent.closeSeq) {
        return false;
      }
      if (
        intent.nativeDropSeq !== undefined &&
        (latestReceivedNativeDropSeqByDocId.get(intent.documentId) ?? 0) > intent.nativeDropSeq
      ) {
        return false;
      }
      return true;
    };

    const recordPendingAuthoritativeOpens = (
      docs: readonly StudyDocument[],
      knownIds: ReadonlySet<string>,
      epochsAtStart: ReadonlyMap<string, number>,
      seqsAtStart: ReadonlyMap<string, number>,
      closeSeqsAtStart: ReadonlyMap<string, number>,
      recentSeqsAtStart: ReadonlyMap<string, number> | undefined,
      recentActiveAtStart: ReadonlyMap<string, number> | undefined,
      activationEpochAtStart: number,
      activationBatch?: DropBatchMeta,
      nativeDropSeq?: number,
    ): void => {
      for (const doc of docs) {
        if (!knownIds.has(doc.id)) continue;
        const seq = seqsAtStart.get(doc.id);
        const closeSeq = closeSeqsAtStart.get(doc.id) ?? 0;
        if (
          seq === undefined ||
          removedDocumentIds.has(doc.id) ||
          isDocumentLocked(doc.id) ||
          getDocumentLockEpoch(doc.id) !== (epochsAtStart.get(doc.id) ?? 0) ||
          getDocumentRefreshSeq(doc.id) !== seq ||
          getDocumentCloseSeq(doc.id) !== closeSeq
        ) {
          continue;
        }
        pendingAuthoritativeOpens.set(doc.id, {
          documentId: doc.id,
          lockEpoch: epochsAtStart.get(doc.id) ?? 0,
          refreshSeq: seq,
          closeSeq,
          recentSeqAtStart: recentSeqsAtStart?.get(doc.id) ?? 0,
          recentActiveAtStart: recentActiveAtStart?.get(doc.id) ?? 0,
          activationEpochAtStart,
          ...(activationBatch !== undefined ? { activationBatch } : {}),
          ...(nativeDropSeq !== undefined ? { nativeDropSeq } : {}),
          order: ++nextPendingOpenOrder,
        });
      }
    };

    const collectLivePendingAuthoritativeOpenIds = (
      excludeIds?: ReadonlySet<string>,
    ): Set<string> => {
      const ids = new Set<string>(excludeIds);
      for (const [id, intent] of pendingAuthoritativeOpens) {
        if (isPendingAuthoritativeOpenLive(intent)) {
          ids.add(id);
        }
      }
      return ids;
    };

    interface ListDocumentsReplaySnapshot {
      detachedResyncSeqAtStart: number;
      pendingOpensAtStart: Map<string, PendingAuthoritativeOpen>;
    }

    const captureListDocumentsReplaySnapshot = (): ListDocumentsReplaySnapshot => ({
      detachedResyncSeqAtStart: detachedResyncSeq,
      pendingOpensAtStart: new Map(pendingAuthoritativeOpens),
    });

    const replayPendingAuthoritativeOpens = async (
      allDocuments: readonly StudyDocument[],
      eligibleIntents: ReadonlyMap<string, PendingAuthoritativeOpen>,
    ): Promise<void> => {
      if (eligibleIntents.size === 0 || pendingAuthoritativeOpens.size === 0) return;
      const byId = new Map(allDocuments.map((doc) => [doc.id, doc]));
      const candidates: Array<{
        intent: PendingAuthoritativeOpen;
        authoritative: StudyDocument;
      }> = [];
      const orderedEntries = [...eligibleIntents.values()].sort((a, b) => a.order - b.order);
      for (const intent of orderedEntries) {
        // Only handle requests that already existed when this `listDocuments()`
        // call started AND are still the active entry for that document (#234).
        if (pendingAuthoritativeOpens.get(intent.documentId) !== intent) {
          continue;
        }
        if (!isPendingAuthoritativeOpenLive(intent)) {
          pendingAuthoritativeOpens.delete(intent.documentId);
          continue;
        }
        const authoritative = byId.get(intent.documentId);
        pendingAuthoritativeOpens.delete(intent.documentId);
        if (!authoritative) continue;
        candidates.push({ intent, authoritative });
      }
      if (candidates.length === 0) return;

      const knownIds = new Set(get().documents.map((doc) => doc.id));
      const verifiedStatuses = await verifyKnownOpenedDocuments(
        candidates.map((entry) => entry.authoritative),
        knownIds,
      );

      const groups: Array<typeof candidates> = [];
      for (const entry of candidates) {
        if (!isPendingAuthoritativeOpenLive(entry.intent)) continue;
        const prevGroup = groups.at(-1);
        const prevIntent = prevGroup?.at(-1)?.intent;
        if (
          prevGroup &&
          prevIntent &&
          prevIntent.activationEpochAtStart === entry.intent.activationEpochAtStart &&
          prevIntent.activationBatch?.source === entry.intent.activationBatch?.source &&
          prevIntent.activationBatch?.seq === entry.intent.activationBatch?.seq
        ) {
          prevGroup.push(entry);
        } else {
          groups.push([entry]);
        }
      }

      // Snapshot the active tab epoch after verification so an older deferred
      // drop never preempts a subsequent user activation while multiple pending
      // batches from the same quiet epoch still resolve in batch order (#234).
      const epochBeforeReplay = activeDocumentEpoch;
      const allToReconcile = new Set<string>();
      for (const group of groups) {
        const liveGroup = group.filter((entry) => isPendingAuthoritativeOpenLive(entry.intent));
        if (liveGroup.length === 0) continue;
        const docs = liveGroup.map((entry) => entry.authoritative);
        const epochsMap = new Map(
          liveGroup.map((entry) => [entry.intent.documentId, entry.intent.lockEpoch]),
        );
        const seqsMap = new Map(
          liveGroup.map((entry) => [entry.intent.documentId, entry.intent.refreshSeq]),
        );
        const recentSeqsMap = new Map(
          liveGroup.map((entry) => [entry.intent.documentId, entry.intent.recentSeqAtStart]),
        );
        const recentActiveMap = new Map(
          liveGroup.map((entry) => [entry.intent.documentId, entry.intent.recentActiveAtStart]),
        );
        const overlappedIds = collectRecentOverlappedIds(docs, recentSeqsMap, recentActiveMap);
        const firstIntent = liveGroup[0]!.intent;
        const allowActivation = epochBeforeReplay === firstIntent.activationEpochAtStart;
        const committedIds = applyOpenedDocuments(
          docs,
          epochsMap,
          seqsMap,
          overlappedIds,
          verifiedStatuses,
          firstIntent.activationBatch,
          allowActivation,
        );
        for (const id of overlappedIds) {
          if (committedIds.has(id) || (!isDocumentLocked(id) && recentNeedsReconcile.has(id))) {
            allToReconcile.add(id);
          }
        }
      }
      if (allToReconcile.size > 0) {
        await reconcileDocumentRecentState([...allToReconcile]);
      }
    };

    const completeAuthoritativeListSync = async (
      allDocuments: readonly StudyDocument[],
      syncSnapshot: DetachedSyncSnapshot,
      replaySnapshot: ListDocumentsReplaySnapshot,
      excludeIds?: ReadonlySet<string>,
    ): Promise<void> => {
      if (detachedResyncSeq === replaySnapshot.detachedResyncSeqAtStart) {
        pendingDetachedResync = false;
      }
      syncAuthoritativeDetachedDocuments(
        allDocuments,
        syncSnapshot,
        collectLivePendingAuthoritativeOpenIds(excludeIds),
      );
      await replayPendingAuthoritativeOpens(allDocuments, replaySnapshot.pendingOpensAtStart);
    };

    const syncDetachedDocumentsAfterReattach = async (
      reattachedDocs: readonly StudyDocument[],
      excludeIds?: ReadonlySet<string>,
      existingSnapshot?: DetachedSyncSnapshot,
      explicitDetachedIds?: readonly string[],
    ): Promise<void> => {
      const snapshot = existingSnapshot ?? captureDetachedSyncSnapshot();
      gateDisplacedCandidates(
        reattachedDocs,
        snapshot,
        excludeIds,
        { phase: 'pending' },
        explicitDetachedIds,
      );
      const replaySnapshot = captureListDocumentsReplaySnapshot();
      try {
        const allDocuments = await backend.listDocuments();
        await completeAuthoritativeListSync(allDocuments, snapshot, replaySnapshot, excludeIds);
      } catch (err) {
        markPendingDetachedResync();
        gateDisplacedCandidates(
          reattachedDocs,
          snapshot,
          excludeIds,
          {
            phase: 'error',
            message: describeError(err),
          },
          explicitDetachedIds,
        );
      }
    };

    const resyncPendingDetachedDocuments = async (
      excludeIds?: ReadonlySet<string>,
    ): Promise<void> => {
      if (!hasPendingDetachedOrOpenResync()) return;
      const snapshot = captureDetachedSyncSnapshot();
      const replaySnapshot = captureListDocumentsReplaySnapshot();
      try {
        const allDocuments = await backend.listDocuments();
        await completeAuthoritativeListSync(allDocuments, snapshot, replaySnapshot, excludeIds);
      } catch {
        // Keep `pendingDetachedResync` set so the next verification or open retries.
        markPendingDetachedResync();
      }
    };

    const reconcileAndApplyOpenedDocuments = async (
      opened: readonly StudyDocument[],
      epochsAtStart: ReadonlyMap<string, number>,
      seqsAtStart: ReadonlyMap<string, number>,
      recentSeqsAtStart?: ReadonlyMap<string, number>,
      recentActiveAtStart?: ReadonlyMap<string, number>,
      activationBatch?: DropBatchMeta,
      explicitDetachedIds?: readonly string[],
      passedCloseSeqsAtStart?: ReadonlyMap<string, number>,
    ) => {
      if (opened.length === 0) return;
      const activationEpochAtStart = activeDocumentEpoch;
      const closeSeqsAtStart = passedCloseSeqsAtStart ?? new Map(documentCloseSeqs);
      const knownDocsById = new Map(get().documents.map((doc) => [doc.id, doc]));
      const knownIds = new Set(knownDocsById.keys());
      const openedIds = new Set(opened.map((doc) => doc.id));
      const reattachedCandidates = opened.filter(
        (doc) => Boolean(knownDocsById.get(doc.id)?.pathDetachedAt) && !doc.pathDetachedAt,
      );
      const preVerifySyncSnapshot = captureDetachedSyncSnapshot();
      const hasDisplacedHint =
        reattachedCandidates.length > 0 || (explicitDetachedIds?.length ?? 0) > 0;
      // Block displaced documents immediately upon receiving a reattaching
      // commit — BEFORE waiting for source verification — so a stale tab at
      // the reclaimed path cannot load the newly bound file while verifying (#234).
      if (hasDisplacedHint) {
        gateDisplacedCandidates(
          reattachedCandidates,
          preVerifySyncSnapshot,
          openedIds,
          { phase: 'pending' },
          explicitDetachedIds,
        );
      }
      const checkSeqConflict = () =>
        opened.some(
          (doc) =>
            !isDocumentLocked(doc.id) &&
            getDocumentLockEpoch(doc.id) === (epochsAtStart.get(doc.id) ?? 0) &&
            getDocumentRefreshSeq(doc.id) !== (seqsAtStart.get(doc.id) ?? 0),
        );
      let hasSeqConflict = checkSeqConflict();
      if (!hasSeqConflict) {
        // Re-opening an already-registered path whose bytes changed on disk
        // returns the existing record with its original hash (#214); verify
        // known documents before applying so the recovery screen shows directly.
        const verifiedStatuses = await verifyKnownOpenedDocuments(opened, knownIds);
        hasSeqConflict = checkSeqConflict();
        if (!hasSeqConflict) {
          const overlappedIds = collectRecentOverlappedIds(
            opened,
            recentSeqsAtStart,
            recentActiveAtStart,
          );
          const committedIds = applyOpenedDocuments(
            opened,
            epochsAtStart,
            seqsAtStart,
            overlappedIds,
            verifiedStatuses,
            activationBatch,
            true,
            closeSeqsAtStart,
          );
          if (hasDisplacedHint) {
            await syncDetachedDocumentsAfterReattach(
              reattachedCandidates,
              committedIds,
              preVerifySyncSnapshot,
              explicitDetachedIds,
            );
          } else if (hasPendingDetachedOrOpenResync()) {
            await resyncPendingDetachedDocuments(committedIds);
          }
          const toReconcile = [...overlappedIds].filter(
            (id) => committedIds.has(id) || (!isDocumentLocked(id) && recentNeedsReconcile.has(id)),
          );
          if (toReconcile.length > 0) {
            await reconcileDocumentRecentState(toReconcile);
          }
          return;
        }
      }
      // Another non-lock open, drop, or refresh completed while this picker or
      // drop was awaiting. Re-read the authoritative DB rows under fresh
      // per-document sequence numbers (keeping `epochsAtStart` so any sync lock
      // still invalidates the request) so a valid selection is applied with the
      // latest path without letting an older response regress state.
      const reconcileSeqs = new Map<string, number>();
      for (const doc of opened) {
        if (
          !isDocumentLocked(doc.id) &&
          getDocumentLockEpoch(doc.id) === (epochsAtStart.get(doc.id) ?? 0)
        ) {
          reconcileSeqs.set(doc.id, nextDocumentRefreshSeq(doc.id));
        }
      }
      const syncSnapshot = hasDisplacedHint ? preVerifySyncSnapshot : captureDetachedSyncSnapshot();
      const replaySnapshot = captureListDocumentsReplaySnapshot();
      let listDocumentsError: unknown = null;
      const [allDocuments, verifiedStatuses] = await Promise.all([
        backend.listDocuments().catch((err: unknown) => {
          listDocumentsError = err;
          return null;
        }),
        verifyKnownOpenedDocuments(opened, knownIds),
      ]);
      const byId = allDocuments ? new Map(allDocuments.map((doc) => [doc.id, doc])) : null;
      const resolved = opened.flatMap((doc) => {
        if (
          removedDocumentIds.has(doc.id) ||
          isDocumentLocked(doc.id) ||
          !reconcileSeqs.has(doc.id) ||
          getDocumentRefreshSeq(doc.id) !== reconcileSeqs.get(doc.id) ||
          getDocumentCloseSeq(doc.id) !== (closeSeqsAtStart.get(doc.id) ?? 0)
        ) {
          return [];
        }
        // When `listDocuments()` fails after a concurrent conflict, never apply
        // an unconfirmed pre-conflict row onto an already-known document (#234).
        if (byId === null) {
          return knownIds.has(doc.id) ? [] : [doc];
        }
        const authoritative = byId.get(doc.id);
        return authoritative ? [authoritative] : [];
      });
      if (byId === null) {
        recordPendingAuthoritativeOpens(
          opened,
          knownIds,
          epochsAtStart,
          reconcileSeqs,
          closeSeqsAtStart,
          recentSeqsAtStart,
          recentActiveAtStart,
          activationEpochAtStart,
          activationBatch,
        );
      }
      if (resolved.length === 0) {
        if (allDocuments !== null) {
          await completeAuthoritativeListSync(allDocuments, syncSnapshot, replaySnapshot);
        } else if (listDocumentsError !== null) {
          if (hasDisplacedHint || hasPendingDetachedOrOpenResync()) {
            markPendingDetachedResync();
            gateDisplacedCandidates(
              reattachedCandidates,
              syncSnapshot,
              openedIds,
              { phase: 'error', message: describeError(listDocumentsError) },
              explicitDetachedIds,
            );
          } else {
            set({ error: describeError(listDocumentsError) });
          }
        }
        return;
      }
      const overlappedIds = collectRecentOverlappedIds(
        resolved,
        recentSeqsAtStart,
        recentActiveAtStart,
      );
      const committedIds = applyOpenedDocuments(
        resolved,
        epochsAtStart,
        reconcileSeqs,
        overlappedIds,
        verifiedStatuses,
        activationBatch,
        true,
        closeSeqsAtStart,
      );
      if (allDocuments !== null) {
        await completeAuthoritativeListSync(
          allDocuments,
          syncSnapshot,
          replaySnapshot,
          committedIds,
        );
      } else if (listDocumentsError !== null) {
        if (hasDisplacedHint || hasPendingDetachedOrOpenResync()) {
          markPendingDetachedResync();
          gateDisplacedCandidates(
            reattachedCandidates,
            syncSnapshot,
            committedIds,
            {
              phase: 'error',
              message: describeError(listDocumentsError),
            },
            explicitDetachedIds,
          );
        } else {
          set({ error: describeError(listDocumentsError) });
        }
      }
      const toReconcile = [...overlappedIds].filter(
        (id) => committedIds.has(id) || (!isDocumentLocked(id) && recentNeedsReconcile.has(id)),
      );
      if (toReconcile.length > 0) {
        await reconcileDocumentRecentState(toReconcile);
      }
    };

    const openNativeDroppedDocuments = (
      dropped: readonly StudyDocument[],
      dropErrors: readonly DroppedDocumentError[],
      batchSeq?: number,
      explicitDetachedIds?: readonly string[],
    ) => {
      const resolvedSeq =
        batchSeq !== undefined
          ? ((nextFallbackNativeDropSeq = Math.max(nextFallbackNativeDropSeq, batchSeq)), batchSeq)
          : ++nextFallbackNativeDropSeq;
      const dropBatch: DropBatchMeta = { source: 'native', seq: resolvedSeq };
      commitDropFeedback(dropped.length, dropErrors, dropBatch);
      const liveDropped = dropped.filter((doc) => {
        if (removedDocumentIds.has(doc.id)) return false;
        const latestDocSeq = latestReceivedNativeDropSeqByDocId.get(doc.id) ?? 0;
        // A strictly newer native batch has already claimed this document: leave
        // its refresh sequence, verification, and activation to the newer batch,
        // while this older batch still handles any unique documents (#241).
        return resolvedSeq >= latestDocSeq;
      });
      for (const doc of liveDropped) {
        latestReceivedNativeDropSeqByDocId.set(doc.id, resolvedSeq);
      }
      if (liveDropped.length === 0) return;
      const knownDocsById = new Map(get().documents.map((doc) => [doc.id, doc]));
      const knownIds = new Set(knownDocsById.keys());
      const hasUnlockedKnownDocument = liveDropped.some(
        (doc) => knownIds.has(doc.id) && !isDocumentLocked(doc.id),
      );
      const hasExplicitDetached = (explicitDetachedIds?.length ?? 0) > 0;
      if (!hasUnlockedKnownDocument && !hasExplicitDetached) {
        // Either all dropped docs are brand new, or every known doc is currently
        // locked (so applyOpenedDocuments skips locked known docs without bumping
        // any refresh sequence and without interfering with in-lock refreshes).
        applyOpenedDocuments(liveDropped, undefined, undefined, undefined, undefined, dropBatch);
        return;
      }
      // Native drop push events carry no request id and may race with sync or
      // move a known document to a new path. Read the authoritative DB rows
      // under both a lock-epoch snapshot and per-document sequence numbers so
      // out-of-order responses can never overwrite a newer path or synced state.
      // Never bump sequence numbers for locked documents, or a drop arriving
      // during a sync lock would invalidate the sync's own `refreshDocument`.
      const activationEpochAtStart = activeDocumentEpoch;
      const epochsAtStart = new Map(documentLockEpochs);
      const closeSeqsAtStart = new Map(documentCloseSeqs);
      const seqsAtStart = new Map<string, number>();
      for (const doc of liveDropped) {
        if (!isDocumentLocked(doc.id)) {
          seqsAtStart.set(doc.id, nextDocumentRefreshSeq(doc.id));
        }
      }
      const syncSnapshot = captureDetachedSyncSnapshot();
      const reattachedCandidates = liveDropped.filter(
        (doc) => Boolean(knownDocsById.get(doc.id)?.pathDetachedAt) && !doc.pathDetachedAt,
      );
      const liveDroppedIds = new Set(liveDropped.map((doc) => doc.id));
      const hasDisplacedHint = reattachedCandidates.length > 0 || hasExplicitDetached;
      if (hasDisplacedHint) {
        gateDisplacedCandidates(
          reattachedCandidates,
          syncSnapshot,
          liveDroppedIds,
          {
            phase: 'pending',
          },
          explicitDetachedIds,
        );
      }
      const recentSeqsAtStart = new Map(recentDocSeq);
      const recentActiveAtStart = new Map(recentActiveOps);
      const replaySnapshot = captureListDocumentsReplaySnapshot();
      void guarded(async () => {
        // Verify every known dropped document BEFORE activating its tab, even
        // when `filePath` changed (e.g. reopened via a directory alias or
        // canonicalized real path after an in-place edit, #214), so the reader
        // never briefly mounts updated bytes under stale anchors.
        let listDocumentsError: unknown = null;
        const [allDocuments, verifiedStatuses] = await Promise.all([
          backend.listDocuments().catch((err: unknown) => {
            listDocumentsError = err;
            return null;
          }),
          verifyKnownOpenedDocuments(liveDropped, knownIds),
        ]);
        const byId = allDocuments ? new Map(allDocuments.map((doc) => [doc.id, doc])) : null;
        const resolved = liveDropped.flatMap((doc) => {
          if (
            removedDocumentIds.has(doc.id) ||
            isDocumentLocked(doc.id) ||
            !seqsAtStart.has(doc.id) ||
            getDocumentRefreshSeq(doc.id) !== seqsAtStart.get(doc.id) ||
            getDocumentCloseSeq(doc.id) !== (closeSeqsAtStart.get(doc.id) ?? 0)
          ) {
            return [];
          }
          // Native drop push events carry no commit version and may arrive late
          // after a newer open/relink moved a known document to a new path.
          // When `listDocuments()` fails, preserve already-known documents'
          // current path and source status and defer their authoritative open
          // until resync recovers (#234).
          if (byId === null) {
            return knownIds.has(doc.id) ? [] : [doc];
          }
          const authoritative = byId.get(doc.id);
          return authoritative ? [authoritative] : [];
        });
        if (byId === null) {
          recordPendingAuthoritativeOpens(
            liveDropped,
            knownIds,
            epochsAtStart,
            seqsAtStart,
            closeSeqsAtStart,
            recentSeqsAtStart,
            recentActiveAtStart,
            activationEpochAtStart,
            dropBatch,
            resolvedSeq,
          );
        }
        if (resolved.length === 0) {
          if (allDocuments !== null) {
            await completeAuthoritativeListSync(allDocuments, syncSnapshot, replaySnapshot);
          } else if (listDocumentsError !== null) {
            if (hasDisplacedHint || hasPendingDetachedOrOpenResync()) {
              markPendingDetachedResync();
              gateDisplacedCandidates(
                reattachedCandidates,
                syncSnapshot,
                liveDroppedIds,
                {
                  phase: 'error',
                  message: describeError(listDocumentsError),
                },
                explicitDetachedIds,
              );
            } else {
              set({ error: describeError(listDocumentsError) });
            }
          }
          return;
        }
        const overlappedIds = collectRecentOverlappedIds(
          resolved,
          recentSeqsAtStart,
          recentActiveAtStart,
        );
        const committedIds = applyOpenedDocuments(
          resolved,
          epochsAtStart,
          seqsAtStart,
          overlappedIds,
          verifiedStatuses,
          dropBatch,
          true,
          closeSeqsAtStart,
        );
        if (allDocuments !== null) {
          await completeAuthoritativeListSync(
            allDocuments,
            syncSnapshot,
            replaySnapshot,
            committedIds,
          );
        } else if (listDocumentsError !== null) {
          if (hasDisplacedHint || hasPendingDetachedOrOpenResync()) {
            markPendingDetachedResync();
            gateDisplacedCandidates(
              reattachedCandidates,
              syncSnapshot,
              committedIds,
              {
                phase: 'error',
                message: describeError(listDocumentsError),
              },
              explicitDetachedIds,
            );
          } else {
            set({ error: describeError(listDocumentsError) });
          }
        }
        const toReconcile = [...overlappedIds].filter(
          (id) => committedIds.has(id) || (!isDocumentLocked(id) && recentNeedsReconcile.has(id)),
        );
        if (toReconcile.length > 0) {
          await reconcileDocumentRecentState(toReconcile);
        }
      });
    };

    // Leaving full screen by any other route (the window's button, View ▸ Exit Full
    // Screen) hands it back to the reader: a later exit from focus mode leaves it be.
    // Only a real true → false transition counts: the first report after a resize can
    // be a stale `false` while the window is still animating into full screen.
    backend.onFullscreenChange((fullscreen) =>
      set((state) =>
        !fullscreen && state.fullscreen
          ? { fullscreen, fullscreenFromFocusMode: false }
          : { fullscreen },
      ),
    );

    // Focus mode's full screen is a convenience, so its requests never raise the error
    // banner, entering or leaving: focus mode works without it, and a window left full
    // screen still has its own way out.
    const leaveFocusModeFullscreen = () => {
      void backend
        .setFullscreen(false)
        .then(() => backend.isFullscreen())
        .then((fullscreen) => set({ fullscreen }))
        .catch(() => undefined);
    };

    const enterFocusModeFullscreen = async () => {
      // The store's flag is only as fresh as the last resize, so ask the window: a
      // full screen the reader already chose stays theirs.
      if (await backend.isFullscreen()) {
        set({ fullscreen: true });
        return;
      }
      if (!get().immersive || get().fullscreenFromFocusMode) return;
      set({ fullscreenFromFocusMode: true });
      await backend.setFullscreen(true);
      if (!(await backend.isFullscreen())) {
        set({ fullscreenFromFocusMode: false });
        return;
      }
      if (get().immersive) {
        // Re-asserted in case a report during the animation handed it back.
        set({ fullscreen: true, fullscreenFromFocusMode: true });
      } else {
        // Focus mode ended while the window was still going full screen.
        set({ fullscreen: true, fullscreenFromFocusMode: false });
        leaveFocusModeFullscreen();
      }
    };

    type QueuedNativeDrop = {
      documents: readonly StudyDocument[];
      errors: readonly DroppedDocumentError[];
      batchSeq?: number;
      detachedDocumentIds?: readonly string[];
    };
    let pendingNativeDrops: QueuedNativeDrop[] = [];

    backend.onFileDrop((event) => {
      if (event.type === 'enter') {
        set({ isDraggingFile: true });
      } else if (event.type === 'leave') {
        set({ isDraggingFile: false });
      } else {
        set({ isDraggingFile: false });
        if (get().status !== 'ready') {
          pendingNativeDrops.push({
            documents: event.documents,
            errors: event.errors,
            ...(event.batchSeq !== undefined ? { batchSeq: event.batchSeq } : {}),
            ...(event.detachedDocumentIds !== undefined
              ? { detachedDocumentIds: event.detachedDocumentIds }
              : {}),
          });
          return;
        }
        openNativeDroppedDocuments(
          event.documents,
          event.errors,
          event.batchSeq,
          event.detachedDocumentIds,
        );
      }
    });

    let lanImportEpoch = 0;
    let lanImportOpSeq = 0;
    let lanImportCatalogSeq = 0;
    let lanTrustedReceiversSeq = 0;
    const lanTrustedMutationSeqById = new Map<string, number>();
    const cancelledLanImportOps = new Set<string>();
    let activeImportSessionId: string | null = null;
    let activeDisconnectPromise: Promise<void> | null = null;
    let pendingRecentAddressCommit: Promise<boolean> | null = null;
    const textWindowSessionDocumentIds = new Map<string, string>();

    const isSourceChangedError = (error: unknown): boolean =>
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error as { code?: unknown }).code === 'source_changed';

    const isStreamCancelledError = (error: unknown): boolean =>
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error as { code?: unknown }).code === 'stream_cancelled';

    const handleTextWindowSessionError = (sessionId: string, error: unknown) => {
      if (!isSourceChangedError(error)) return;
      const docId = textWindowSessionDocumentIds.get(sessionId);
      if (docId) {
        void checkDocumentSource(docId);
      }
    };

    backend.onLanShareEvent((payload: LanShareEventPayload) => {
      if (!isLanShareSnapshot(payload.snapshot)) return;
      set((state) => ({
        lanShare: {
          ...state.lanShare,
          snapshot: payload.snapshot,
        },
      }));
    });

    return {
      status: 'idle',
      error: null,
      dropFeedback: null,
      backendKind: backend.kind,
      content: {
        loadDocumentSource: async (document) => {
          const liveDoc = get().documents.find((candidate) => candidate.id === document.id);
          if (
            isSourceVerificationBlocking(document.id) ||
            gatedDisplacedDocumentIds.has(document.id) ||
            Boolean(document.pathDetachedAt) ||
            Boolean(liveDoc?.pathDetachedAt)
          ) {
            throw { code: 'stream_cancelled', message: 'source verification pending' };
          }
          return backend.loadDocumentSource(document);
        },
        readTextStream: async (documentId, encoding, onChunk, signal) => {
          const liveDoc = get().documents.find((candidate) => candidate.id === documentId);
          if (
            isSourceVerificationBlocking(documentId) ||
            gatedDisplacedDocumentIds.has(documentId) ||
            Boolean(liveDoc?.pathDetachedAt)
          ) {
            throw { code: 'stream_cancelled', message: 'source verification pending' };
          }
          return backend.readTextStream(documentId, encoding, onChunk, signal);
        },
        ...(backend.openTextWindowSession
          ? {
              openTextWindowSession: async (
                documentId: string,
                encoding: string | null,
                signal?: AbortSignal,
              ) => {
                const verification = get().documentSourceVerifications[documentId];
                const docAtStart = get().documents.find((candidate) => candidate.id === documentId);
                if (
                  gatedDisplacedDocumentIds.has(documentId) ||
                  verification?.phase === 'error' ||
                  Boolean(docAtStart?.pathDetachedAt)
                ) {
                  throw { code: 'stream_cancelled', message: 'source verification pending' };
                }
                const lockEpoch = getDocumentLockEpoch(documentId);
                const seqAtStart = sourceVerifySeqs.get(documentId) ?? 0;
                const activeProbe = pendingTxtWindowProbes.get(documentId);
                const matchingProbe =
                  activeProbe &&
                  docAtStart &&
                  activeProbe.filePath === docAtStart.filePath &&
                  activeProbe.fileHash === docAtStart.fileHash &&
                  activeProbe.lockEpoch === lockEpoch
                    ? activeProbe
                    : undefined;

                const rawOpen = backend.openTextWindowSession!(documentId, encoding, signal);
                const windowEntry: InFlightTextWindowOpen | null = docAtStart
                  ? {
                      filePath: docAtStart.filePath,
                      fileHash: docAtStart.fileHash,
                      lockEpoch,
                      promise: rawOpen,
                    }
                  : null;
                if (windowEntry) {
                  inFlightTextWindowOpens.set(documentId, windowEntry);
                }

                let info: TextWindowSessionInfo | null;
                try {
                  info = await rawOpen;
                } catch (error) {
                  if (windowEntry && inFlightTextWindowOpens.get(documentId) === windowEntry) {
                    inFlightTextWindowOpens.delete(documentId);
                  }
                  if (matchingProbe) {
                    settlePendingTxtWindowProbe(
                      documentId,
                      { kind: 'needs-verify' },
                      matchingProbe,
                    );
                  }
                  if (isSourceChangedError(error)) {
                    pendingTxtLaunchVerifications.delete(documentId);
                    void checkDocumentSource(documentId);
                  } else if (!signal?.aborted && !isStreamCancelledError(error)) {
                    const wasPendingLaunch = pendingTxtLaunchVerifications.delete(documentId);
                    if (wasPendingLaunch || isSourceVerificationBlocking(documentId)) {
                      void reverifyDocumentSourceSilently(documentId);
                    }
                  }
                  throw error;
                }

                if (windowEntry && inFlightTextWindowOpens.get(documentId) === windowEntry) {
                  inFlightTextWindowOpens.delete(documentId);
                }

                if (info) {
                  textWindowSessionDocumentIds.set(info.sessionId, documentId);
                  pendingTxtLaunchVerifications.delete(documentId);
                  // Windowed TXT already computed and verified the file's full SHA-256
                  // during its single indexing pass (#218).
                  const liveDoc = get().documents.find((candidate) => candidate.id === documentId);
                  const stillSameVersion =
                    !removedDocumentIds.has(documentId) &&
                    !isDocumentLocked(documentId) &&
                    getDocumentLockEpoch(documentId) === lockEpoch &&
                    (sourceVerifySeqs.get(documentId) ?? 0) === seqAtStart &&
                    liveDoc !== undefined &&
                    docAtStart !== undefined &&
                    liveDoc.filePath === docAtStart.filePath &&
                    liveDoc.fileHash === docAtStart.fileHash;
                  if (stillSameVersion) {
                    const okStatus: DocumentSourceStatus = {
                      documentId,
                      state: 'ok',
                      currentFileHash: liveDoc.fileHash,
                      fileSizeBytes: info.totalBytes,
                    };
                    set((state) => ({
                      documentSourceStatuses: {
                        ...state.documentSourceStatuses,
                        [documentId]: okStatus,
                      },
                      documentSourceVerifications: {
                        ...state.documentSourceVerifications,
                        [documentId]: { phase: 'verified' },
                      },
                    }));
                    if (matchingProbe) {
                      settlePendingTxtWindowProbe(
                        documentId,
                        { kind: 'windowed-ok', status: okStatus },
                        matchingProbe,
                      );
                    }
                  } else if (matchingProbe) {
                    settlePendingTxtWindowProbe(documentId, { kind: 'superseded' }, matchingProbe);
                  }
                  return info;
                }

                // Small TXT (<= streaming threshold): `openTextWindowSession` did not
                // hash the file. Release any pending probe waiters BEFORE running normal
                // verification so all waiters coalesce onto a single verify call (#218).
                if (matchingProbe) {
                  settlePendingTxtWindowProbe(documentId, { kind: 'needs-verify' }, matchingProbe);
                }
                const needsVerification =
                  pendingTxtLaunchVerifications.delete(documentId) ||
                  isSourceVerificationBlocking(documentId);
                if (needsVerification) {
                  const status = await reverifyDocumentSourceSilently(documentId);
                  if (signal?.aborted) {
                    throw { code: 'stream_cancelled', message: 'stream cancelled by consumer' };
                  }
                  if (
                    !status ||
                    status.state !== 'ok' ||
                    isSourceVerificationBlocking(documentId)
                  ) {
                    throw {
                      code: 'stream_cancelled',
                      message: 'source verification blocked text stream',
                    };
                  }
                }
                return null;
              },
            }
          : {}),
        ...(backend.readTextWindow
          ? {
              readTextWindow: async (sessionId: string, startRow: number, rowCount: number) => {
                try {
                  return await backend.readTextWindow!(sessionId, startRow, rowCount);
                } catch (error) {
                  handleTextWindowSessionError(sessionId, error);
                  throw error;
                }
              },
            }
          : {}),
        ...(backend.resolveTextWindowOffset
          ? {
              resolveTextWindowOffset: async (sessionId: string, byteOffset: number) => {
                try {
                  return await backend.resolveTextWindowOffset!(sessionId, byteOffset);
                } catch (error) {
                  handleTextWindowSessionError(sessionId, error);
                  throw error;
                }
              },
            }
          : {}),
        ...(backend.readTextWindowSlice
          ? {
              readTextWindowSlice: async (
                sessionId: string,
                startByte: number,
                endByte: number,
              ) => {
                try {
                  return await backend.readTextWindowSlice!(sessionId, startByte, endByte);
                } catch (error) {
                  handleTextWindowSessionError(sessionId, error);
                  throw error;
                }
              },
            }
          : {}),
        ...(backend.searchTextWindow
          ? {
              searchTextWindow: async (
                sessionId: string,
                query: string,
                options: {
                  caseSensitive: boolean;
                  wholeWord: boolean;
                  matchDiacritics: boolean;
                  maxMatches?: number;
                },
                signal?: AbortSignal,
              ) => {
                try {
                  return await backend.searchTextWindow!(sessionId, query, options, signal);
                } catch (error) {
                  handleTextWindowSessionError(sessionId, error);
                  throw error;
                }
              },
            }
          : {}),
        ...(backend.closeTextWindowSession
          ? {
              closeTextWindowSession: (sessionId: string) => {
                textWindowSessionDocumentIds.delete(sessionId);
                return backend.closeTextWindowSession!(sessionId);
              },
            }
          : {}),
      },
      documents: [],
      documentSourceStatuses: {},
      documentSourceVerifications: {},
      pendingRelinkLayoutConflicts: {},
      relinkingDocumentIds: {},
      relinkedNonceByDocumentId: {},
      anchorVerificationByDocumentId: {},
      openDocumentIds: [],
      activeDocumentId: null,
      closedDocumentIds: [],
      lockedDocumentIds: [],
      isDraggingFile: false,
      immersive: false,
      paneLayout: { ...DEFAULT_WORKSPACE_PANE_LAYOUT },
      fullscreen: false,
      fullscreenFromFocusMode: false,
      chromeStyle: backend.chromeStyle,
      readingPreferences: { ...DEFAULT_READING_PREFERENCES },
      pdfLayouts: {},
      bookmarks: [],
      notebook: null,
      annotations: [],
      deletedAnnotationHistory: [],
      deletedCardHistory: [],
      deletedEdgeHistory: [],
      undoableDeletions: [],
      deletionOrder: [],
      lastConfirmedDeletionOpId: 0,
      cards: [],
      nodes: [],
      edges: [],
      selection: null,
      isExcerpting: false,
      excerptingAnnotationIds: [],
      selectedNodeId: null,
      nestingTargetNodeId: null,
      nestingTargetNonce: 0,
      revealRequest: null,
      inspectRequest: null,
      excerptNonce: 0,
      lastExcerptParentTitle: null,
      nodeSizes: {},
      jumpRequest: null,
      lanShare: { ...INITIAL_LAN_SHARE_SLICE, snapshot: { ...INITIAL_LAN_SHARE_SNAPSHOT } },
      lanImport: { ...INITIAL_LAN_IMPORT_SLICE },
      lanTrustedReceivers: [],
      lanRecentSourceAddresses: [],
      lanHasSavedPairings: false,

      async initialize() {
        if (get().status === 'loading' || get().status === 'ready') return;
        set({ status: 'loading', error: null });
        try {
          const [documents, notebooks, readingPreferences, bookmarks, session, fullscreen] =
            await Promise.all([
              backend.listDocuments(),
              backend.listNotebooks(),
              backend.getReadingPreferences(),
              backend.listBookmarks(),
              backend.getWorkspaceSession(),
              // The window may start full screen (restored by the OS) before any resize.
              backend.isFullscreen().catch(() => false),
            ]);
          const notebook = notebooks[0] ?? (await backend.createNotebook(DEFAULT_NOTEBOOK_TITLE));
          const graph = await backend.loadNotebookGraph(notebook.id);
          const knownIds = new Set(documents.map((doc) => doc.id));
          const openDocumentIds = session.openDocumentIds.filter(
            (id) => knownIds.has(id) && !isDocumentLocked(id),
          );
          const activeDocumentId =
            session.activeDocumentId && openDocumentIds.includes(session.activeDocumentId)
              ? session.activeDocumentId
              : (openDocumentIds.at(-1) ?? null);
          const documentsById = new Map(documents.map((doc) => [doc.id, doc]));
          const initialVerifications: Record<string, DocumentSourceVerificationState> = {};
          for (const id of openDocumentIds) {
            const doc = documentsById.get(id);
            const allowWindowedTxtBootstrap = Boolean(
              mountedWorkspaceCount > 0 && backend.openTextWindowSession && doc?.format === 'txt',
            );
            initialVerifications[id] = { phase: 'pending', allowWindowedTxtBootstrap };
            if (allowWindowedTxtBootstrap && doc) {
              // Register pending TXT window probe BEFORE publishing `status: 'ready'`
              // so jumps/switches that fire before `<TxtViewer>` mounts still wait
              // for the single windowed-TXT probe/indexing pass (#218).
              registerPendingTxtWindowProbe(
                id,
                doc.filePath,
                doc.fileHash,
                getDocumentLockEpoch(id),
              );
              pendingTxtLaunchVerifications.add(id);
            }
          }
          set({
            status: 'ready',
            documents,
            documentSourceStatuses: {},
            documentSourceVerifications: initialVerifications,
            openDocumentIds,
            activeDocumentId,
            immersive: session.immersive,
            paneLayout: session.paneLayout
              ? { ...session.paneLayout }
              : { ...DEFAULT_WORKSPACE_PANE_LAYOUT },
            fullscreen,
            readingPreferences,
            bookmarks,
            ...graph,
          });
          if (pendingNativeDrops.length > 0) {
            const queued = pendingNativeDrops;
            pendingNativeDrops = [];
            for (const drop of queued) {
              openNativeDroppedDocuments(
                drop.documents,
                drop.errors,
                drop.batchSeq,
                drop.detachedDocumentIds,
              );
            }
          }
          // Verify restored tabs in the background without blocking launch (#218):
          // check the active tab first, then inactive tabs. When the workspace UI
          // is mounted, restored TXT tabs let `openTextWindowSession` run first so
          // windowed TXT files hash once during indexing while small TXT files wait
          // for verification before streaming.
          const orderedIds = activeDocumentId
            ? [activeDocumentId, ...openDocumentIds.filter((id) => id !== activeDocumentId)]
            : [...openDocumentIds];
          const tabsToVerify: Array<{ id: string; seqAtSchedule: number }> = [];
          for (const id of orderedIds) {
            const seqAtSchedule = sourceVerifySeqs.get(id) ?? 0;
            if (seqAtSchedule > 0) continue;
            if (get().documentSourceVerifications[id]?.phase === 'verified') continue;
            if (pendingTxtWindowProbes.has(id)) continue;
            tabsToVerify.push({ id, seqAtSchedule });
          }
          if (tabsToVerify.length > 0) {
            void (async () => {
              for (const { id, seqAtSchedule } of tabsToVerify) {
                if (
                  removedDocumentIds.has(id) ||
                  isDocumentLocked(id) ||
                  !get().openDocumentIds.includes(id) ||
                  (sourceVerifySeqs.get(id) ?? 0) !== seqAtSchedule
                ) {
                  continue;
                }
                await reverifyDocumentSourceSilently(id);
              }
            })();
          }
        } catch (error) {
          set({ status: 'error', error: describeError(error) });
        }
      },

      dismissError: () => set({ error: null }),
      dismissDropFeedback: () => set({ dropFeedback: null }),

      async openDocument() {
        const epochsAtStart = new Map(documentLockEpochs);
        const seqsAtStart = new Map(documentRefreshSeqs);
        const closeSeqsAtStart = new Map(documentCloseSeqs);
        const recentSeqsAtStart = new Map(recentDocSeq);
        const recentActiveAtStart = new Map(recentActiveOps);
        await guarded(async () => {
          const picked = await backend.pickDocument();
          if (picked === null) return;
          await reconcileAndApplyOpenedDocuments(
            [picked.document],
            epochsAtStart,
            seqsAtStart,
            recentSeqsAtStart,
            recentActiveAtStart,
            undefined,
            picked.detachedDocumentIds,
            closeSeqsAtStart,
          );
        });
      },

      async reopenRecentDocument(documentId) {
        if (isDocumentLocked(documentId)) return;
        const docAtStart = get().documents.find((doc) => doc.id === documentId);
        if (!docAtStart) return;
        const lockEpoch = getDocumentLockEpoch(documentId);
        const refreshSeq = nextDocumentRefreshSeq(documentId);
        const op = beginRecentOp(documentId);
        const isReopenStale = () =>
          removedDocumentIds.has(documentId) ||
          isDocumentLocked(documentId) ||
          getDocumentLockEpoch(documentId) !== lockEpoch ||
          getDocumentRefreshSeq(documentId) !== refreshSeq;
        const syncTouchedRecentFields = (touched: StudyDocument) => {
          if (!op.isUncontested()) {
            op.markOverlapIfNeeded();
            return;
          }
          set((state) => ({
            documents: state.documents.map((doc) =>
              doc.id === documentId ? { ...doc, ...pickRecentFields(touched) } : doc,
            ),
          }));
        };
        try {
          await guarded(async () => {
            // Let both promises settle so an early verification failure never ends the Recent
            // operation before an in-flight `touchDocumentOpened` finishes committing.
            const [touchResult, statusResult] = await Promise.allSettled([
              backend.touchDocumentOpened(documentId),
              verifyDocumentSourceCoalesced(documentId, docAtStart, lockEpoch, isReopenStale, {
                reserveVerifySeq: true,
              }),
            ]);
            if (touchResult.status === 'rejected') {
              throw touchResult.reason;
            }
            const touched = touchResult.value;
            if (statusResult.status === 'rejected') {
              if (!isDocumentLocked(documentId) && getDocumentLockEpoch(documentId) === lockEpoch) {
                syncTouchedRecentFields(touched);
              } else {
                recentNeedsReconcile.add(documentId);
              }
              throw statusResult.reason;
            }
            const verification = statusResult.value;
            // A close-and-apply lock or newer open/drop/refresh may have occurred
            // while awaiting backend I/O, invalidating this snapshot.
            if (verification.kind === 'stale' || isReopenStale()) {
              if (!removedDocumentIds.has(documentId)) {
                recentNeedsReconcile.add(documentId);
              }
              return;
            }
            const applyRecentDirectly = op.isUncontested();
            if (!applyRecentDirectly) op.markOverlapIfNeeded();
            // Separate Recent metadata/tab activation from source-verification publishing (#218):
            // - Reused results were already published by their owning indexing/verify pass.
            // - Fresh results publish only if no newer verification advanced `sourceVerifySeqs`
            //   while `touchDocumentOpened` was still in flight, and never advance the sequence
            //   again at commit time (which would drop a newer in-flight `Changed` result).
            const shouldPublishStatus =
              verification.kind === 'fresh' &&
              verification.verifySeq !== null &&
              sourceVerifySeqs.get(documentId) === verification.verifySeq;
            if (shouldPublishStatus) {
              pendingTxtLaunchVerifications.delete(documentId);
              settlePendingTxtWindowProbe(documentId, { kind: 'superseded' });
            }
            set((state) => ({
              documents: state.documents.map((doc) => {
                if (doc.id !== documentId) return doc;
                const nextDetached = touched.pathDetachedAt ?? null;
                return applyRecentDirectly
                  ? { ...doc, ...pickRecentFields(touched), pathDetachedAt: nextDetached }
                  : { ...doc, pathDetachedAt: nextDetached };
              }),
              ...(shouldPublishStatus
                ? {
                    documentSourceStatuses: {
                      ...state.documentSourceStatuses,
                      [documentId]: verification.status,
                    },
                    documentSourceVerifications: {
                      ...state.documentSourceVerifications,
                      [documentId]: { phase: 'verified' },
                    },
                  }
                : {}),
              openDocumentIds: state.openDocumentIds.includes(documentId)
                ? state.openDocumentIds
                : [...state.openDocumentIds, documentId],
              closedDocumentIds: withoutClosed(state.closedDocumentIds, documentId),
              activeDocumentId: documentId,
              selection: state.activeDocumentId === documentId ? state.selection : null,
            }));
            persistSession();
          });
        } finally {
          await op.finish();
        }
      },

      async hideRecentDocument(documentId) {
        if (!get().documents.some((doc) => doc.id === documentId)) return;
        const op = beginRecentOp(documentId);
        try {
          await guarded(async () => {
            const updated = await backend.hideDocumentFromRecent(documentId);
            if (!op.isUncontested()) {
              op.markOverlapIfNeeded();
              return;
            }
            set((state) => ({
              documents: state.documents.map((doc) =>
                doc.id === documentId
                  ? { ...doc, hiddenFromRecentAt: updated.hiddenFromRecentAt ?? null }
                  : doc,
              ),
            }));
          });
        } finally {
          await op.finish();
        }
      },

      async restoreRecentDocument(documentId) {
        if (!get().documents.some((doc) => doc.id === documentId)) return;
        const op = beginRecentOp(documentId);
        try {
          await guarded(async () => {
            const updated = await backend.restoreDocumentToRecent(documentId);
            if (!op.isUncontested()) {
              op.markOverlapIfNeeded();
              return;
            }
            set((state) => ({
              documents: state.documents.map((doc) =>
                doc.id === documentId
                  ? { ...doc, hiddenFromRecentAt: updated.hiddenFromRecentAt ?? null }
                  : doc,
              ),
            }));
          });
        } finally {
          await op.finish();
        }
      },

      async deleteManagedDocumentCopy(documentId) {
        const existing = get().documents.find((doc) => doc.id === documentId);
        if (!existing) return null;
        const release = acquireLock(documentId);
        let result: DeleteManagedCopyResult | null = null;
        try {
          if (
            get().openDocumentIds.includes(documentId) ||
            (mountedViewerCounts.get(documentId) ?? 0) > 0
          ) {
            await get().closeDocumentAndFlush(documentId);
          }
          await guarded(async () => {
            const deleted = await backend.deleteManagedDocumentCopy(documentId);
            result = deleted;
            if (deleted.documentDeleted) {
              set((state) => {
                const nextOpen = state.openDocumentIds.filter((id) => id !== documentId);
                const nextActive =
                  state.activeDocumentId === documentId
                    ? (nextOpen.at(-1) ?? null)
                    : state.activeDocumentId;
                const nextStatuses = { ...state.documentSourceStatuses };
                delete nextStatuses[documentId];
                const nextPdfLayouts = { ...state.pdfLayouts };
                delete nextPdfLayouts[documentId];
                const nextVerifications = { ...state.anchorVerificationByDocumentId };
                delete nextVerifications[documentId];
                const nextNonces = { ...state.relinkedNonceByDocumentId };
                delete nextNonces[documentId];
                const nextSourceVerifications = { ...state.documentSourceVerifications };
                delete nextSourceVerifications[documentId];
                settlePendingTxtWindowProbe(documentId, { kind: 'superseded' });
                inFlightSourceVerifications.delete(documentId);
                inFlightTextWindowOpens.delete(documentId);
                pendingTxtLaunchVerifications.delete(documentId);
                return {
                  documents: state.documents.filter((doc) => doc.id !== documentId),
                  openDocumentIds: nextOpen,
                  closedDocumentIds: withoutClosed(state.closedDocumentIds, documentId),
                  activeDocumentId: nextActive,
                  bookmarks: state.bookmarks.filter((bm) => bm.documentId !== documentId),
                  documentSourceStatuses: nextStatuses,
                  documentSourceVerifications: nextSourceVerifications,
                  pdfLayouts: nextPdfLayouts,
                  anchorVerificationByDocumentId: nextVerifications,
                  relinkedNonceByDocumentId: nextNonces,
                  selection: state.selection?.documentId === documentId ? null : state.selection,
                  jumpRequest:
                    state.jumpRequest?.documentId === documentId ? null : state.jumpRequest,
                };
              });
              persistSession();
            } else {
              const kept = deleted.document ?? null;
              set((state) => ({
                documents: kept
                  ? state.documents.map((doc) => (doc.id === documentId ? kept : doc))
                  : state.documents,
                closedDocumentIds: withoutClosed(state.closedDocumentIds, documentId),
                ...(deleted.fileDeleted
                  ? {
                      documentSourceStatuses: {
                        ...state.documentSourceStatuses,
                        [documentId]: {
                          documentId,
                          state: 'missing' as const,
                          currentFileHash: null,
                          fileSizeBytes: null,
                        },
                      },
                      documentSourceVerifications: {
                        ...state.documentSourceVerifications,
                        [documentId]: { phase: 'verified' as const },
                      },
                    }
                  : {}),
              }));
              persistSession();
            }
          });
        } finally {
          release();
        }
        return result;
      },

      async reportDocumentTitle(documentId, title, expectedFileHash) {
        if (isSourceVerificationBlocking(documentId)) return;
        const current = get().documents.find((doc) => doc.id === documentId);
        if (!current || current.fileHash !== expectedFileHash || current.displayTitle === title) {
          return;
        }
        const seq = nextDocumentTitleSeq(documentId);
        try {
          const updated = await backend.setDocumentDisplayTitle(
            documentId,
            title,
            expectedFileHash,
          );
          if (!updated || documentTitleSeqs.get(documentId) !== seq) return;
          set((state) => ({
            // Merge only `displayTitle` when the source fileHash still matches so concurrent
            // relinks, cursor updates, or Recent changes are never clobbered.
            documents: state.documents.map((doc) =>
              doc.id === documentId && doc.fileHash === expectedFileHash
                ? { ...doc, displayTitle: updated.displayTitle ?? null }
                : doc,
            ),
          }));
        } catch {
          // Display-title persistence is opportunistic; keep the file-stem fallback on failure.
        }
      },

      async setDocumentBilingualSwapped(documentId, swapped) {
        const current = get().documents.find((doc) => doc.id === documentId);
        if (
          !current ||
          current.format !== 'epub' ||
          Boolean(current.epubBilingualSwapped) === swapped
        ) {
          return;
        }
        // Update optimistically so the reader swaps immediately, then reconcile with backend.
        set((state) => ({
          documents: state.documents.map((doc) =>
            doc.id === documentId ? { ...doc, epubBilingualSwapped: swapped } : doc,
          ),
        }));
        try {
          const updated = await backend.setDocumentBilingualSwapped(documentId, swapped);
          set((state) => ({
            documents: state.documents.map((doc) =>
              doc.id === documentId
                ? { ...doc, epubBilingualSwapped: Boolean(updated.epubBilingualSwapped) }
                : doc,
            ),
          }));
        } catch (error) {
          set((state) => ({
            documents: state.documents.map((doc) =>
              doc.id === documentId
                ? { ...doc, epubBilingualSwapped: Boolean(current.epubBilingualSwapped) }
                : doc,
            ),
            error: describeError(error),
          }));
        }
      },

      reportAnchorVerification(report) {
        const currentDoc = get().documents.find((doc) => doc.id === report.documentId);
        if (!currentDoc || currentDoc.fileHash !== report.fileHash) return;
        set((state) => {
          const existing = state.anchorVerificationByDocumentId[report.documentId];
          if (
            existing &&
            existing.fileHash === report.fileHash &&
            sameIdList(existing.mismatchedAnnotationIds, report.mismatchedAnnotationIds) &&
            sameIdList(existing.matchedAnnotationIds, report.matchedAnnotationIds) &&
            sameIdList(existing.mismatchedBookmarkIds, report.mismatchedBookmarkIds) &&
            sameIdList(existing.matchedBookmarkIds, report.matchedBookmarkIds)
          ) {
            return state;
          }
          return {
            anchorVerificationByDocumentId: {
              ...state.anchorVerificationByDocumentId,
              [report.documentId]: {
                documentId: report.documentId,
                fileHash: report.fileHash,
                mismatchedAnnotationIds: [...report.mismatchedAnnotationIds],
                matchedAnnotationIds: [...report.matchedAnnotationIds],
                mismatchedBookmarkIds: [...report.mismatchedBookmarkIds],
                matchedBookmarkIds: [...report.matchedBookmarkIds],
              },
            },
          };
        });
      },

      async reopenClosedDocument() {
        const { closedDocumentIds, openDocumentIds, documents, lockedDocumentIds } = get();
        const documentId = selectReopenableDocumentId(
          closedDocumentIds,
          openDocumentIds,
          documents,
          lockedDocumentIds,
        );
        if (documentId === null) return;
        await get().reopenRecentDocument(documentId);
      },

      verifyDocumentSource(documentId) {
        return checkDocumentSource(documentId);
      },

      cancelRelinkLayoutConflict(documentId) {
        if (get().relinkingDocumentIds[documentId]) return;
        set((state) => {
          const pending = state.pendingRelinkLayoutConflicts[documentId];
          if (!pending || pending.submittingChoice !== undefined) return state;
          const next = { ...state.pendingRelinkLayoutConflicts };
          delete next[documentId];
          return { pendingRelinkLayoutConflicts: next };
        });
      },

      async relinkDocument(documentId, confirmInPlace = false, duplicateLayoutResolution) {
        const existingBeforeRelink = get().documents.find((doc) => doc.id === documentId);
        if (!existingBeforeRelink) return null;
        if (get().relinkingDocumentIds[documentId]) return null;
        const wasDetachedBeforeRelink = Boolean(existingBeforeRelink.pathDetachedAt);
        set((state) => {
          const pending = state.pendingRelinkLayoutConflicts[documentId];
          return {
            relinkingDocumentIds: {
              ...state.relinkingDocumentIds,
              [documentId]: true,
            },
            ...(duplicateLayoutResolution !== undefined && pending
              ? {
                  pendingRelinkLayoutConflicts: {
                    ...state.pendingRelinkLayoutConflicts,
                    [documentId]: {
                      ...pending,
                      submittingChoice: duplicateLayoutResolution.choice,
                    },
                  },
                }
              : {}),
          };
        });
        const op = beginRecentOp(documentId);
        let relinked: RelinkDocumentResult | null = null;
        let relinkFailed = false;
        try {
          await guarded(async () => {
            let result: RelinkDocumentResult | null;
            try {
              result =
                duplicateLayoutResolution === undefined
                  ? await backend.relinkDocument(documentId, confirmInPlace)
                  : await backend.relinkDocument(
                      documentId,
                      confirmInPlace,
                      duplicateLayoutResolution,
                    );
            } catch (err) {
              relinkFailed = true;
              set((state) => {
                if (!(documentId in state.pendingRelinkLayoutConflicts)) return state;
                const next = { ...state.pendingRelinkLayoutConflicts };
                delete next[documentId];
                return { pendingRelinkLayoutConflicts: next };
              });
              throw err;
            }
            if (!result) return;
            relinked = result;
            if (result.layoutConflict) {
              const conflict = result.layoutConflict;
              set((state) => ({
                pendingRelinkLayoutConflicts: {
                  ...state.pendingRelinkLayoutConflicts,
                  [documentId]: {
                    conflict,
                    confirmInPlace,
                    ...(duplicateLayoutResolution !== undefined
                      ? { refreshedAfterChange: true }
                      : {}),
                  },
                },
              }));
              return;
            }
            nextDocumentRefreshSeq(documentId);
            nextSourceVerifySeq(documentId);
            nextDocumentTitleSeq(documentId);
            gatedDisplacedDocumentIds.delete(documentId);
            pendingAuthoritativeOpens.delete(documentId);
            if (result.contentChanged) {
              documentContentEpochs.set(
                documentId,
                (documentContentEpochs.get(documentId) ?? 0) + 1,
              );
            }
            const applyRecentDirectly = op.isUncontested();
            if (!applyRecentDirectly) op.markOverlapIfNeeded();
            const removedId = result.removedDocumentId ?? null;
            pendingTxtLaunchVerifications.delete(documentId);
            settlePendingTxtWindowProbe(documentId, { kind: 'superseded' });
            inFlightSourceVerifications.delete(documentId);
            inFlightTextWindowOpens.delete(documentId);
            if (removedId !== null) {
              removedDocumentIds.add(removedId);
              pendingAuthoritativeOpens.delete(removedId);
              pendingTxtLaunchVerifications.delete(removedId);
              settlePendingTxtWindowProbe(removedId, { kind: 'superseded' });
              inFlightSourceVerifications.delete(removedId);
              inFlightTextWindowOpens.delete(removedId);
              nextDocumentRefreshSeq(removedId);
              nextSourceVerifySeq(removedId);
              nextDocumentTitleSeq(removedId);
              bumpRecentDocSeq(removedId);
              recentNeedsReconcile.delete(removedId);
            }
            const hasRelinkDisplacedHint =
              (wasDetachedBeforeRelink && !result.document.pathDetachedAt) ||
              (result.detachedDocumentIds?.length ?? 0) > 0;
            const preRelinkSyncSnapshot = hasRelinkDisplacedHint
              ? captureDetachedSyncSnapshot()
              : undefined;
            if (hasRelinkDisplacedHint && preRelinkSyncSnapshot) {
              gateDisplacedCandidates(
                [result.document],
                preRelinkSyncSnapshot,
                new Set([documentId]),
                { phase: 'pending' },
                result.detachedDocumentIds,
              );
            }
            let sessionChanged = false;
            set((state) => {
              const nextPendingConflicts = { ...state.pendingRelinkLayoutConflicts };
              delete nextPendingConflicts[documentId];
              if (removedId !== null) {
                delete nextPendingConflicts[removedId];
              }
              const nextVerifications = { ...state.anchorVerificationByDocumentId };
              if (result.contentChanged) {
                delete nextVerifications[documentId];
              }
              if (removedId !== null) {
                delete nextVerifications[removedId];
              }
              const nextSourceStatuses: Record<string, DocumentSourceStatus> = {
                ...state.documentSourceStatuses,
                [documentId]: {
                  documentId,
                  state: 'ok',
                  currentFileHash: result.document.fileHash,
                  fileSizeBytes: null,
                },
              };
              const nextRelinkedNonces: Record<string, number> = {
                ...state.relinkedNonceByDocumentId,
                [documentId]: (state.relinkedNonceByDocumentId[documentId] ?? 0) + 1,
              };
              const nextPdfLayouts = { ...state.pdfLayouts };
              if (result.resolvedPdfLayout) {
                nextPdfLayouts[documentId] = result.resolvedPdfLayout;
              }
              let nextOpenDocumentIds = state.openDocumentIds;
              let nextClosedDocumentIds = state.closedDocumentIds;
              let nextActiveDocumentId = state.activeDocumentId;
              if (removedId !== null) {
                delete nextSourceStatuses[removedId];
                delete nextRelinkedNonces[removedId];
                delete nextPdfLayouts[removedId];
                nextOpenDocumentIds = state.openDocumentIds.filter((id) => id !== removedId);
                nextClosedDocumentIds = state.closedDocumentIds.filter((id) => id !== removedId);
                if (nextActiveDocumentId === removedId) {
                  nextActiveDocumentId = nextOpenDocumentIds.includes(documentId)
                    ? documentId
                    : (nextOpenDocumentIds.at(-1) ?? null);
                }
                sessionChanged =
                  nextOpenDocumentIds.length !== state.openDocumentIds.length ||
                  nextActiveDocumentId !== state.activeDocumentId;
              }
              return {
                documents: state.documents
                  .filter((doc) => doc.id !== removedId)
                  .map((doc) => {
                    if (doc.id !== documentId) return doc;
                    return applyRecentDirectly
                      ? result.document
                      : { ...result.document, ...pickRecentFields(doc) };
                  }),
                pendingRelinkLayoutConflicts: nextPendingConflicts,
                openDocumentIds: nextOpenDocumentIds,
                closedDocumentIds: nextClosedDocumentIds,
                activeDocumentId: nextActiveDocumentId,
                pdfLayouts: nextPdfLayouts,
                ...(result.contentChanged
                  ? {
                      annotations: state.annotations.map((ann) =>
                        ann.documentId === documentId
                          ? {
                              ...ann,
                              locationLabel: null,
                            }
                          : ann,
                      ),
                      deletedAnnotationHistory: state.deletedAnnotationHistory.map((entry) =>
                        entry.annotation.documentId === documentId
                          ? {
                              ...entry,
                              annotation: {
                                ...entry.annotation,
                                locationLabel: null,
                              },
                            }
                          : entry,
                      ),
                      anchorVerificationByDocumentId: nextVerifications,
                    }
                  : removedId !== null
                    ? { anchorVerificationByDocumentId: nextVerifications }
                    : {}),
                documentSourceStatuses: nextSourceStatuses,
                documentSourceVerifications: (() => {
                  const next = { ...state.documentSourceVerifications };
                  next[documentId] = { phase: 'verified' };
                  if (removedId !== null) delete next[removedId];
                  return next;
                })(),
                relinkedNonceByDocumentId: nextRelinkedNonces,
                selection:
                  state.selection?.documentId === documentId ||
                  (removedId !== null && state.selection?.documentId === removedId)
                    ? null
                    : state.selection,
              };
            });
            if (sessionChanged) persistSession();
            if (hasRelinkDisplacedHint) {
              await syncDetachedDocumentsAfterReattach(
                [result.document],
                new Set([documentId]),
                preRelinkSyncSnapshot,
                result.detachedDocumentIds,
              );
            } else if (hasPendingDetachedOrOpenResync()) {
              await resyncPendingDetachedDocuments(new Set([documentId]));
            }
          });
        } finally {
          set((state) => {
            const hasBusy = documentId in state.relinkingDocumentIds;
            const pending = state.pendingRelinkLayoutConflicts[documentId];
            const hasSubmitting = pending?.submittingChoice !== undefined;
            if (!hasBusy && !hasSubmitting) return state;
            const nextRelinking = { ...state.relinkingDocumentIds };
            delete nextRelinking[documentId];
            if (hasSubmitting && pending) {
              const restPending: PendingRelinkLayoutConflict = {
                conflict: pending.conflict,
                confirmInPlace: pending.confirmInPlace,
                ...(pending.refreshedAfterChange !== undefined
                  ? { refreshedAfterChange: pending.refreshedAfterChange }
                  : {}),
              };
              return {
                relinkingDocumentIds: nextRelinking,
                pendingRelinkLayoutConflicts: {
                  ...state.pendingRelinkLayoutConflicts,
                  [documentId]: restPending,
                },
              };
            }
            return { relinkingDocumentIds: nextRelinking };
          });
          await op.finish();
        }
        if (relinkFailed) {
          await reverifyDocumentSourceSilently(documentId);
        }
        return relinked;
      },

      async openAsNewDocument(documentId) {
        if (!get().documents.some((doc) => doc.id === documentId)) return null;
        if (get().relinkingDocumentIds[documentId]) return null;
        set((state) => ({
          relinkingDocumentIds: {
            ...state.relinkingDocumentIds,
            [documentId]: true,
          },
        }));
        const op = beginRecentOp(documentId);
        let openedResult: OpenAsNewDocumentResult | null = null;
        let openFailed = false;
        try {
          await guarded(async () => {
            let result: OpenAsNewDocumentResult;
            try {
              result = await backend.openAsNewDocument(documentId);
            } catch (err) {
              openFailed = true;
              set((state) => {
                if (!(documentId in state.pendingRelinkLayoutConflicts)) return state;
                const next = { ...state.pendingRelinkLayoutConflicts };
                delete next[documentId];
                return { pendingRelinkLayoutConflicts: next };
              });
              throw err;
            }
            openedResult = result;
            const newDoc = result.document;
            const detachedDoc = result.detachedDocument;
            const extraDetachedIds = result.additionalDetachedDocumentIds ?? [];
            const affectedIds = [documentId, newDoc.id, ...extraDetachedIds];
            for (const id of affectedIds) {
              gatedDisplacedDocumentIds.delete(id);
              pendingAuthoritativeOpens.delete(id);
              nextDocumentRefreshSeq(id);
              nextSourceVerifySeq(id);
              nextDocumentTitleSeq(id);
              pendingTxtLaunchVerifications.delete(id);
              settlePendingTxtWindowProbe(id, { kind: 'superseded' });
              inFlightSourceVerifications.delete(id);
              inFlightTextWindowOpens.delete(id);
            }
            const applyRecentDirectly = op.isUncontested();
            if (!applyRecentDirectly) op.markOverlapIfNeeded();
            const extraDetachedSet = new Set(extraDetachedIds);
            const detachedTimestamp = detachedDoc.pathDetachedAt ?? new Date().toISOString();

            set((state) => {
              const nextPendingConflicts = { ...state.pendingRelinkLayoutConflicts };
              delete nextPendingConflicts[documentId];
              for (const extraId of extraDetachedIds) {
                delete nextPendingConflicts[extraId];
              }

              const nextSourceStatuses: Record<string, DocumentSourceStatus> = {
                ...state.documentSourceStatuses,
                [documentId]: {
                  documentId,
                  state: 'missing',
                  currentFileHash: null,
                  fileSizeBytes: null,
                },
                [newDoc.id]: {
                  documentId: newDoc.id,
                  state: 'ok',
                  currentFileHash: newDoc.fileHash,
                  fileSizeBytes: null,
                },
              };
              for (const extraId of extraDetachedIds) {
                nextSourceStatuses[extraId] = {
                  documentId: extraId,
                  state: 'missing',
                  currentFileHash: null,
                  fileSizeBytes: null,
                };
              }

              const nextSourceVerifications = { ...state.documentSourceVerifications };
              nextSourceVerifications[documentId] = { phase: 'verified' };
              nextSourceVerifications[newDoc.id] = { phase: 'verified' };
              for (const extraId of extraDetachedIds) {
                nextSourceVerifications[extraId] = { phase: 'verified' };
              }

              const nextPdfLayouts = { ...state.pdfLayouts };
              delete nextPdfLayouts[documentId];

              let hasNewDoc = false;
              const updatedDocuments = state.documents.map((doc) => {
                if (doc.id === documentId) {
                  return applyRecentDirectly
                    ? detachedDoc
                    : { ...detachedDoc, ...pickRecentFields(doc) };
                }
                if (doc.id === newDoc.id) {
                  hasNewDoc = true;
                  return newDoc;
                }
                if (extraDetachedSet.has(doc.id)) {
                  return { ...doc, pathDetachedAt: detachedTimestamp };
                }
                return doc;
              });
              const nextDocuments = hasNewDoc ? updatedDocuments : [...updatedDocuments, newDoc];

              // Replace the old recovery tab with the newly opened document tab,
              // avoiding duplicate tabs if `newDoc` was already open elsewhere.
              let nextOpenDocumentIds: string[];
              const oldIndex = state.openDocumentIds.indexOf(documentId);
              if (oldIndex !== -1) {
                const alreadyOpen = state.openDocumentIds.includes(newDoc.id);
                nextOpenDocumentIds = alreadyOpen
                  ? state.openDocumentIds.filter((id) => id !== documentId)
                  : state.openDocumentIds.map((id) => (id === documentId ? newDoc.id : id));
              } else if (state.openDocumentIds.includes(newDoc.id)) {
                nextOpenDocumentIds = state.openDocumentIds;
              } else {
                nextOpenDocumentIds = [...state.openDocumentIds, newDoc.id];
              }

              return {
                documents: nextDocuments,
                pendingRelinkLayoutConflicts: nextPendingConflicts,
                openDocumentIds: nextOpenDocumentIds,
                activeDocumentId: newDoc.id,
                closedDocumentIds: withoutClosed(state.closedDocumentIds, newDoc.id),
                pdfLayouts: nextPdfLayouts,
                documentSourceStatuses: nextSourceStatuses,
                documentSourceVerifications: nextSourceVerifications,
                selection: state.selection?.documentId === documentId ? null : state.selection,
              };
            });
            persistSession();
          });
        } finally {
          set((state) => {
            if (!(documentId in state.relinkingDocumentIds)) return state;
            const nextRelinking = { ...state.relinkingDocumentIds };
            delete nextRelinking[documentId];
            return { relinkingDocumentIds: nextRelinking };
          });
          await op.finish();
        }
        if (openFailed) {
          await reverifyDocumentSourceSilently(documentId);
        }
        return openedResult;
      },

      async dropFiles(files, options) {
        if (files.length === 0) return;
        const batchSeq = ++nextHtmlDropBatchSeq;
        const epochsAtStart = new Map(documentLockEpochs);
        const seqsAtStart = new Map(documentRefreshSeqs);
        const closeSeqsAtStart = new Map(documentCloseSeqs);
        const recentSeqsAtStart = new Map(recentDocSeq);
        const recentActiveAtStart = new Map(recentActiveOps);
        await guarded(async () => {
          const { documents, errors, detachedDocumentIds } = await backend.dropFiles(
            files,
            options,
          );
          const dropBatch: DropBatchMeta = { source: 'html', seq: batchSeq };
          commitDropFeedback(documents.length, errors, dropBatch);
          await reconcileAndApplyOpenedDocuments(
            documents,
            epochsAtStart,
            seqsAtStart,
            recentSeqsAtStart,
            recentActiveAtStart,
            dropBatch,
            detachedDocumentIds,
            closeSeqsAtStart,
          );
        });
      },

      activateDocument(documentId) {
        if (isDocumentLocked(documentId)) return;
        if (documentId === get().activeDocumentId) return;
        set({ activeDocumentId: documentId, selection: null });
        persistSession();
        void checkDocumentSource(documentId);
      },

      closeDocument(documentId) {
        pendingTxtLaunchVerifications.delete(documentId);
        settlePendingTxtWindowProbe(documentId, { kind: 'superseded' });
        inFlightSourceVerifications.delete(documentId);
        inFlightTextWindowOpens.delete(documentId);
        if (!get().openDocumentIds.includes(documentId)) return;
        pendingAuthoritativeOpens.delete(documentId);
        nextDocumentCloseSeq(documentId);
        set((state) => {
          const index = state.openDocumentIds.indexOf(documentId);
          if (index === -1) return state;
          const openDocumentIds = state.openDocumentIds.filter((id) => id !== documentId);
          const activeDocumentId =
            state.activeDocumentId === documentId
              ? (openDocumentIds[Math.min(index, openDocumentIds.length - 1)] ?? null)
              : state.activeDocumentId;
          const pdfLayouts = { ...state.pdfLayouts };
          delete pdfLayouts[documentId];
          const documentSourceVerifications = { ...state.documentSourceVerifications };
          delete documentSourceVerifications[documentId];
          return {
            openDocumentIds,
            activeDocumentId,
            pdfLayouts,
            documentSourceVerifications,
            // ⇧⌘T remembers the order tabs were closed in, bounded for the session.
            closedDocumentIds: [
              ...withoutClosed(state.closedDocumentIds, documentId),
              documentId,
            ].slice(-MAX_CLOSED_TABS),
            selection: state.selection?.documentId === documentId ? null : state.selection,
            jumpRequest: state.jumpRequest?.documentId === documentId ? null : state.jumpRequest,
          };
        });
        persistSession();
      },

      async flushCursorWrites(documentId) {
        // Loop in case another cursor write starts while awaiting the current batch.
        for (;;) {
          const writes = pendingCursorWrites.get(documentId);
          if (!writes || writes.size === 0) return;
          await Promise.allSettled([...writes]);
        }
      },

      registerWorkspaceHost() {
        mountedWorkspaceCount += 1;
        let unregistered = false;
        return () => {
          if (unregistered) return;
          unregistered = true;
          mountedWorkspaceCount = Math.max(0, mountedWorkspaceCount - 1);
          if (mountedWorkspaceCount === 0) {
            // Release any pending TXT probes when no workspace UI remains mounted
            // so waiting callers fall back cleanly instead of hanging (#218).
            for (const [docId] of [...pendingTxtWindowProbes]) {
              settlePendingTxtWindowProbe(docId, { kind: 'needs-verify' });
            }
          }
        };
      },

      registerMountedViewer(documentId) {
        mountedViewerCounts.set(documentId, (mountedViewerCounts.get(documentId) ?? 0) + 1);
        let unregistered = false;
        return () => {
          if (unregistered) return;
          unregistered = true;
          const current = mountedViewerCounts.get(documentId) ?? 0;
          if (current <= 1) {
            mountedViewerCounts.delete(documentId);
            const waiters = viewerUnmountWaiters.get(documentId);
            if (waiters) {
              viewerUnmountWaiters.delete(documentId);
              for (const resolve of waiters) resolve();
            }
          } else {
            mountedViewerCounts.set(documentId, current - 1);
          }
        };
      },

      lockDocument(documentId) {
        return acquireLock(documentId);
      },

      async withDocumentLock(documentId, run) {
        const release = acquireLock(documentId);
        try {
          return await run();
        } finally {
          release();
        }
      },

      async closeDocumentAndFlush(documentId) {
        const release = acquireLock(documentId);
        try {
          const isMounted = (mountedViewerCounts.get(documentId) ?? 0) > 0;
          const wasOpen = get().openDocumentIds.includes(documentId);
          // Wait whenever a viewer is still mounted, even if a concurrent
          // `closeDocumentAndFlush` already removed `documentId` from
          // `openDocumentIds` before React committed the unmount.
          let unmountPromise: Promise<void> | null = null;
          if (isMounted) {
            unmountPromise = new Promise<void>((resolve) => {
              let waiters = viewerUnmountWaiters.get(documentId);
              if (!waiters) {
                waiters = new Set();
                viewerUnmountWaiters.set(documentId, waiters);
              }
              waiters.add(resolve);
            });
          }
          if (wasOpen) {
            get().closeDocument(documentId);
          }
          if (unmountPromise) {
            await unmountPromise;
          }
          await get().flushCursorWrites(documentId);
        } finally {
          release();
        }
      },

      async refreshDocument(documentId) {
        const lockEpoch = getDocumentLockEpoch(documentId);
        const startedWhileLocked = isDocumentLocked(documentId);
        const refreshSeq = nextDocumentRefreshSeq(documentId);
        const recentAtStart = recentDocSeq.get(documentId) ?? 0;
        const activeAtStart = recentActiveOps.get(documentId) ?? 0;
        let refreshed: StudyDocument | null = null;
        await guarded(async () => {
          const documents = await backend.listDocuments();
          if (
            getDocumentLockEpoch(documentId) !== lockEpoch ||
            getDocumentRefreshSeq(documentId) !== refreshSeq ||
            (!startedWhileLocked && isDocumentLocked(documentId))
          ) {
            return;
          }
          const target = documents.find((doc) => doc.id === documentId);
          if (!target) return;
          refreshed = target;
          set((state) => {
            const previous = state.documents.find((doc) => doc.id === documentId);
            const hasRecentOverlap =
              activeAtStart > 0 ||
              (recentActiveOps.get(documentId) ?? 0) > 0 ||
              (recentDocSeq.get(documentId) ?? 0) !== recentAtStart ||
              recentNeedsReconcile.has(documentId);
            const nextTarget =
              previous !== undefined && hasRecentOverlap
                ? { ...target, ...pickRecentFields(previous) }
                : target;
            const nextDocuments = previous
              ? state.documents.map((doc) => (doc.id === documentId ? nextTarget : doc))
              : [...state.documents, nextTarget];

            const wasMissing = state.documentSourceStatuses[documentId]?.state === 'missing';
            const filePathChanged = previous !== undefined && previous.filePath !== target.filePath;
            const reattached = Boolean(previous?.pathDetachedAt) && !target.pathDetachedAt;
            if (wasMissing && (filePathChanged || reattached)) {
              return {
                documents: nextDocuments,
                documentSourceStatuses: {
                  ...state.documentSourceStatuses,
                  [documentId]: {
                    documentId,
                    state: 'ok',
                    currentFileHash: target.fileHash,
                    fileSizeBytes: null,
                  },
                },
                relinkedNonceByDocumentId: {
                  ...state.relinkedNonceByDocumentId,
                  [documentId]: (state.relinkedNonceByDocumentId[documentId] ?? 0) + 1,
                },
                selection: state.selection?.documentId === documentId ? null : state.selection,
              };
            }

            return { documents: nextDocuments };
          });
        });
        return refreshed;
      },

      async refreshBookmarks(documentId) {
        const lockEpoch = getDocumentLockEpoch(documentId);
        const startedWhileLocked = isDocumentLocked(documentId);
        const refreshSeq = (bookmarkRefreshSeqs.get(documentId) ?? 0) + 1;
        bookmarkRefreshSeqs.set(documentId, refreshSeq);
        await guarded(async () => {
          const allBookmarks = await backend.listBookmarks();
          if (
            getDocumentLockEpoch(documentId) !== lockEpoch ||
            bookmarkRefreshSeqs.get(documentId) !== refreshSeq ||
            (!startedWhileLocked && isDocumentLocked(documentId))
          ) {
            return;
          }
          const forDocument = allBookmarks.filter((bookmark) => bookmark.documentId === documentId);
          set((state) => ({
            bookmarks: [
              ...state.bookmarks.filter((bookmark) => bookmark.documentId !== documentId),
              ...forDocument,
            ],
          }));
        });
      },

      async setFullscreen(fullscreen) {
        await guarded(async () => {
          await backend.setFullscreen(fullscreen);
          set({ fullscreen: await backend.isFullscreen() });
        });
      },

      onMenuCommand: (listener) => backend.onMenuCommand(listener),

      async setMenuItemStates(states) {
        // A menu that lags a moment behind is harmless; an error banner for it is not.
        await backend.setMenuItemStates(states).catch(() => undefined);
      },

      onBeforeClose: (listener) => backend.onBeforeClose(listener),

      setPaneLayout(patch) {
        const current = get().paneLayout;
        const next: WorkspacePaneLayout = { ...current, ...patch };
        if (
          next.mindMapOpen === current.mindMapOpen &&
          next.inspectorOpen === current.inspectorOpen &&
          next.mindMapSize === current.mindMapSize &&
          next.inspectorSize === current.inspectorSize
        ) {
          return;
        }
        set({ paneLayout: next });
        persistSession();
      },

      setImmersive(immersive) {
        if (get().immersive === immersive) return;
        set({ immersive });
        persistSession();
        const { readingPreferences, fullscreen, fullscreenFromFocusMode } = get();
        if (immersive && readingPreferences.focusModeFullScreen && !fullscreen) {
          void enterFocusModeFullscreen().catch(() => set({ fullscreenFromFocusMode: false }));
        } else if (!immersive && fullscreenFromFocusMode) {
          set({ fullscreenFromFocusMode: false });
          leaveFocusModeFullscreen();
        }
      },

      reportCursor(documentId, anchor, progress) {
        if (anchor === null || isSourceVerificationBlocking(documentId)) return;
        set((state) => ({
          documents: state.documents.map((document) =>
            document.id === documentId
              ? { ...document, lastCursorAnchor: anchor, lastProgress: progress ?? null }
              : document,
          ),
        }));
        let writes = pendingCursorWrites.get(documentId);
        if (!writes) {
          writes = new Set();
          pendingCursorWrites.set(documentId, writes);
        }
        const bucket = writes;
        const tracked = guarded(() =>
          backend.updateDocumentCursor(documentId, anchor, progress),
        ).finally(() => {
          bucket.delete(tracked);
          if (bucket.size === 0) pendingCursorWrites.delete(documentId);
        });
        bucket.add(tracked);
      },

      captureUrl: (annotationId) => backend.captureUrl(annotationId),

      setSelection: (selection) => {
        if (selection !== null && isSourceVerificationBlocking(selection.documentId)) return;
        set({ selection });
      },

      async excerptSelection() {
        const { selection, notebook, isExcerpting, nestingTargetNodeId, nodes, cards } = get();
        if (!selection || !notebook || isExcerpting) return;
        if (isSourceVerificationBlocking(selection.documentId)) return;

        // Capture selection, target parent, and document version at trigger time so
        // later target switches never redirect this excerpt, while deferring placement
        // into the serialized queue so concurrent card writes cannot collide (#186).
        const notebookIdAtCall = notebook.id;
        const capturedParentNode = nestingTargetNodeId
          ? nodes.find((node) => node.id === nestingTargetNodeId && node.notebookId === notebook.id)
          : undefined;
        const capturedParentNodeId = capturedParentNode?.id ?? null;
        const parentTitleBeforeWrite = capturedParentNode
          ? (cards.find((card) => card.id === capturedParentNode.cardId)?.title ?? null)
          : null;

        const versionAtStart = getDocumentVersion(selection.documentId);
        const expectedFileHash = selection.sourceFileHash ?? versionAtStart.fileHash;
        activeSelectionExcerpt = true;
        set({ isExcerpting: true });
        const run = async () => {
          try {
            const {
              notebook: currentNotebook,
              nodes: currentNodes,
              cards: currentCards,
              annotations: currentAnnotations,
              nodeSizes: currentNodeSizes,
            } = get();
            if (!currentNotebook || currentNotebook.id !== notebookIdAtCall) {
              activeSelectionExcerpt = false;
              set((state) => ({ isExcerpting: state.excerptingAnnotationIds.length > 0 }));
              return;
            }

            const liveParentNode = capturedParentNodeId
              ? currentNodes.find(
                  (node) =>
                    node.id === capturedParentNodeId && node.notebookId === currentNotebook.id,
                )
              : undefined;
            const parentNodeId = liveParentNode?.id ?? null;
            const newSize = estimateCardSize({ hasCapture: selection.imagePng !== null });
            const position = computeNextCardPosition(
              currentNodes,
              currentCards,
              currentAnnotations,
              currentNodeSizes,
              parentNodeId,
              newSize,
            );

            const created = await backend.createExcerpt({
              documentId: selection.documentId,
              notebookId: currentNotebook.id,
              anchor: selection.anchor,
              excerptText: selection.text,
              excerptImagePng: selection.imagePng,
              color: DEFAULT_EXCERPT_COLOR,
              parentNodeId,
              posX: position.x,
              posY: position.y,
              locationLabel: selection.locationLabel ?? null,
              expectedFileHash,
            });
            const reconciled = await reconcileAnnotationWithBackend(
              currentNotebook.id,
              created.annotation,
              selection.documentId,
              versionAtStart,
            );
            let resolvedParentTitle: string | null = null;
            let needsBackendRefresh = false;
            activeSelectionExcerpt = false;
            // Only clear the selection the user excerpted: they may have made a
            // new one while the write was in flight.
            set((state) => {
              const final = resolveAnnotationForState(state, reconciled);
              needsBackendRefresh = final.stale;
              resolvedParentTitle = liveParentNode
                ? (state.cards.find((card) => card.id === liveParentNode.cardId)?.title ??
                  parentTitleBeforeWrite)
                : null;
              return {
                annotations: state.annotations.some((a) => a.id === final.annotation.id)
                  ? state.annotations
                  : [...state.annotations, final.annotation],
                cards: state.cards.some((c) => c.id === created.card.id)
                  ? state.cards
                  : [...state.cards, created.card],
                nodes: state.nodes.some((n) => n.id === created.node.id)
                  ? state.nodes
                  : [...state.nodes, created.node],
                edges:
                  created.edge && !state.edges.some((e) => e.id === created.edge!.id)
                    ? [...state.edges, created.edge]
                    : state.edges,
                selection: state.selection === selection ? null : state.selection,
                isExcerpting: state.excerptingAnnotationIds.length > 0,
                excerptNonce: state.excerptNonce + 1,
                lastExcerptParentTitle: resolvedParentTitle,
              };
            });
            // The new card is selected and shown so it can be found, but the
            // nesting target stays whatever the reader chose.
            get().revealNode(created.node.id, resolvedParentTitle);
            if (needsBackendRefresh) {
              await refreshAnnotationLocationFromBackend(
                currentNotebook.id,
                created.annotation.id,
                selection.documentId,
              );
            }
          } catch (error) {
            activeSelectionExcerpt = false;
            // Drop the selection if its source document changed under it; otherwise keep it for retry.
            set((state) => ({
              isExcerpting: state.excerptingAnnotationIds.length > 0,
              error: describeError(error),
              selection:
                state.selection === selection &&
                hasStateDocumentContentChanged(state, selection.documentId, versionAtStart)
                  ? null
                  : state.selection,
            }));
          }
        };
        await enqueueCardGraphOp(run);
      },

      async excerptAnnotation(annotationId) {
        const initial = get();
        if (!initial.notebook || initial.excerptingAnnotationIds.includes(annotationId)) {
          return;
        }
        if (initial.cards.some((card) => card.annotationIds.includes(annotationId))) {
          get().showAnnotationCard(annotationId);
          return;
        }
        if (!initial.annotations.some((candidate) => candidate.id === annotationId)) return;

        const notebookIdAtCall = initial.notebook.id;
        const capturedParentNodeId =
          initial.nestingTargetNodeId !== null
            ? (initial.nodes.find(
                (node) =>
                  node.id === initial.nestingTargetNodeId && node.notebookId === notebookIdAtCall,
              )?.id ?? null)
            : null;
        const pendingAtCall = pendingAnnotationUpdates.get(annotationId);
        const noteAtCall = latestNoteWrites.get(annotationId);
        // Watch any note write already in flight (or part of an active update chain) when
        // this excerpt is requested, plus any note write started while this excerpt waits in
        // `cardGraphQueue`. Historical failures that already settled before this request do not
        // poison future excerpts (e.g., after the user cancels a failed draft) (#124).
        const minRelevantNoteSeq =
          pendingAtCall?.noteSeq ??
          (noteAtCall && !noteAtCall.settled ? noteAtCall.seq : (noteAtCall?.seq ?? 0) + 1);
        const releaseExcerpting = (extra?: Partial<StudySyncState>) => {
          set((state) => {
            const remaining = state.excerptingAnnotationIds.filter((id) => id !== annotationId);
            return {
              isExcerpting: activeSelectionExcerpt || remaining.length > 0,
              excerptingAnnotationIds: remaining,
              ...extra,
            };
          });
        };

        set((state) => ({
          isExcerpting: true,
          excerptingAnnotationIds: state.excerptingAnnotationIds.includes(annotationId)
            ? state.excerptingAnnotationIds
            : [...state.excerptingAnnotationIds, annotationId],
        }));

        const run = async () => {
          try {
            // Drain any queued note/color edits for this highlight so the new card's
            // seeded `markdownNotes` reflects the latest saved note, and abort if the
            // latest relevant note write failed — even if it already settled while this
            // excerpt was waiting in `cardGraphQueue` (#124).
            for (;;) {
              const priorUpdates = pendingAnnotationUpdates.get(annotationId);
              if (priorUpdates) {
                await priorUpdates.settled;
                continue;
              }
              const latestNote = latestNoteWrites.get(annotationId);
              if (
                latestNote &&
                latestNote.seq >= minRelevantNoteSeq &&
                !(await latestNote.result)
              ) {
                const currentNote = latestNoteWrites.get(annotationId);
                if (
                  !pendingAnnotationUpdates.has(annotationId) &&
                  currentNote?.seq === latestNote.seq
                ) {
                  releaseExcerpting();
                  return;
                }
                continue;
              }
              break;
            }

            const { notebook, annotations, cards, nodes, nodeSizes } = get();
            if (!notebook || notebook.id !== notebookIdAtCall || pendingDeletes.has(annotationId)) {
              releaseExcerpting();
              return;
            }
            if (cards.some((card) => card.annotationIds.includes(annotationId))) {
              releaseExcerpting();
              get().showAnnotationCard(annotationId);
              return;
            }
            const annotation = annotations.find((candidate) => candidate.id === annotationId);
            if (!annotation) {
              releaseExcerpting();
              return;
            }

            const parentNode = capturedParentNodeId
              ? nodes.find(
                  (node) => node.id === capturedParentNodeId && node.notebookId === notebook.id,
                )
              : undefined;
            const parentNodeId = parentNode?.id ?? null;
            const parentTitleBeforeWrite = parentNode
              ? (cards.find((card) => card.id === parentNode.cardId)?.title ?? null)
              : null;

            const newSize = estimateCardSize({
              hasCapture: annotation.excerptImagePath !== null,
              hasNotes: annotationHasNote(annotation),
            });
            const position = computeNextCardPosition(
              nodes,
              cards,
              annotations,
              nodeSizes,
              parentNodeId,
              newSize,
            );

            const created = await backend.createCardForAnnotation({
              annotationId: annotation.id,
              notebookId: notebook.id,
              parentNodeId,
              posX: position.x,
              posY: position.y,
            });
            let resolvedParentTitle: string | null = null;
            set((state) => {
              const remaining = state.excerptingAnnotationIds.filter((id) => id !== annotationId);
              resolvedParentTitle = parentNode
                ? (state.cards.find((card) => card.id === parentNode.cardId)?.title ??
                  parentTitleBeforeWrite)
                : null;
              return {
                cards: state.cards.some((c) => c.id === created.card.id)
                  ? state.cards
                  : [...state.cards, created.card],
                nodes: state.nodes.some((n) => n.id === created.node.id)
                  ? state.nodes
                  : [...state.nodes, created.node],
                edges:
                  created.edge && !state.edges.some((e) => e.id === created.edge!.id)
                    ? [...state.edges, created.edge]
                    : state.edges,
                isExcerpting: activeSelectionExcerpt || remaining.length > 0,
                excerptingAnnotationIds: remaining,
                excerptNonce: state.excerptNonce + 1,
                lastExcerptParentTitle: resolvedParentTitle,
              };
            });
            get().revealNode(created.node.id, resolvedParentTitle);
          } catch (error) {
            releaseExcerpting({ error: describeError(error) });
          }
        };

        await enqueueCardGraphOp(run);
      },

      async createOwnCard(options) {
        const initial = get();
        const notebookIdAtCall = initial.notebook?.id;
        if (!notebookIdAtCall) return null;

        // Capture explicit position or the active nesting target at invocation time so
        // changing, clearing, or deleting targets while queued never silently attaches
        // this card to a different parent (#186).
        const explicitPosition = options?.position
          ? { x: options.position.x, y: options.position.y }
          : null;
        const capturedParentNodeId =
          explicitPosition === null && initial.nestingTargetNodeId !== null
            ? (initial.nodes.find(
                (node) =>
                  node.id === initial.nestingTargetNodeId && node.notebookId === notebookIdAtCall,
              )?.id ?? null)
            : null;
        const title = options?.title?.trim() || DEFAULT_OWN_CARD_TITLE;

        let createdResult: CreatedCard | null = null;
        const run = async () => {
          try {
            const { notebook, annotations, cards, nodes, nodeSizes } = get();
            if (!notebook || notebook.id !== notebookIdAtCall) return;

            const newSize = estimateCardSize({});
            let parentNodeId: string | null = null;
            let position: { x: number; y: number };
            if (explicitPosition) {
              position = computeNonOverlappingPositionNear(
                nodes,
                cards,
                annotations,
                nodeSizes,
                explicitPosition,
                newSize,
              );
            } else {
              // Verify the captured parent still exists in this notebook; if it was
              // deleted while queued, promote to a root card (matching `deleteCard`'s
              // child-promotion semantics) rather than re-attaching to a later target.
              const liveParentNode = capturedParentNodeId
                ? nodes.find(
                    (node) => node.id === capturedParentNodeId && node.notebookId === notebook.id,
                  )
                : undefined;
              parentNodeId = liveParentNode?.id ?? null;
              position = computeNextCardPosition(
                nodes,
                cards,
                annotations,
                nodeSizes,
                parentNodeId,
                newSize,
              );
            }

            const created = await backend.createCard({
              notebookId: notebook.id,
              title,
              parentNodeId,
              posX: position.x,
              posY: position.y,
            });
            createdResult = created;
            revealNonce += 1;
            inspectNonce += 1;
            set((state) => ({
              cards: state.cards.some((c) => c.id === created.card.id)
                ? state.cards
                : [...state.cards, created.card],
              nodes: state.nodes.some((n) => n.id === created.node.id)
                ? state.nodes
                : [...state.nodes, created.node],
              edges:
                created.edge && !state.edges.some((e) => e.id === created.edge!.id)
                  ? [...state.edges, created.edge]
                  : state.edges,
              selectedNodeId: created.node.id,
              revealRequest: {
                nonce: revealNonce,
                nodeId: created.node.id,
                openMindMap: true,
              },
              inspectRequest: {
                nonce: inspectNonce,
                nodeId: created.node.id,
                focusField: 'title',
              },
            }));
          } catch (error) {
            set({ error: describeError(error) });
          }
        };

        await enqueueCardGraphOp(run);
        return createdResult;
      },

      showAnnotationCard(annotationId) {
        const { cards, nodes } = get();
        const node = nodes.find((candidate) => {
          const card = cards.find((c) => c.id === candidate.cardId);
          return card !== undefined && card.annotationIds.includes(annotationId);
        });
        if (!node) return;
        revealNonce += 1;
        set({
          selectedNodeId: node.id,
          revealRequest: {
            nonce: revealNonce,
            nodeId: node.id,
            openMindMap: true,
          },
        });
      },

      async createAnnotationFromSelection(options) {
        const { selection, notebook, isExcerpting } = get();
        if (!selection || !notebook || isExcerpting) return null;
        if (isSourceVerificationBlocking(selection.documentId)) return null;

        const versionAtStart = getDocumentVersion(selection.documentId);
        const expectedFileHash = selection.sourceFileHash ?? versionAtStart.fileHash;
        let created: Annotation | null = null;
        await guarded(async () => {
          const saved = await backend.createAnnotation({
            documentId: selection.documentId,
            notebookId: notebook.id,
            anchor: selection.anchor,
            excerptText: selection.text,
            excerptImagePng: selection.imagePng,
            note: options?.note ?? null,
            color: options?.color ?? DEFAULT_EXCERPT_COLOR,
            style: options?.style ?? 'highlight',
            locationLabel: selection.locationLabel ?? null,
            expectedFileHash,
          });
          const reconciled = await reconcileAnnotationWithBackend(
            notebook.id,
            saved,
            selection.documentId,
            versionAtStart,
          );
          let needsBackendRefresh = false;
          set((state) => {
            const final = resolveAnnotationForState(state, reconciled);
            created = final.annotation;
            needsBackendRefresh = final.stale;
            return {
              annotations: [...state.annotations, final.annotation],
              selection: state.selection === selection ? null : state.selection,
            };
          });
          if (needsBackendRefresh) {
            const refreshed = await refreshAnnotationLocationFromBackend(
              notebook.id,
              saved.id,
              selection.documentId,
            );
            if (refreshed) created = refreshed;
          }
        });
        return created;
      },

      async updateAnnotation(annotationId, patch) {
        const mergePatchFields = (current: Annotation, updated: Annotation): Annotation => ({
          ...current,
          note: patch.note !== null ? (updated.note ?? null) : (current.note ?? null),
          color: patch.color !== null ? updated.color : current.color,
          style: patch.style !== undefined && patch.style !== null ? updated.style : current.style,
        });
        const run = async (): Promise<boolean> => {
          const { notebook, annotations, deletedAnnotationHistory } = get();
          const existing =
            annotations.find((candidate) => candidate.id === annotationId) ??
            pendingDeletes.get(annotationId)?.snapshot ??
            deletedAnnotationHistory.find((entry) => entry.annotation.id === annotationId)
              ?.annotation;
          const versionAtStart = existing ? getDocumentVersion(existing.documentId) : null;
          let succeeded = false;
          await guarded(async () => {
            const updated = await backend.updateAnnotation(annotationId, patch);
            const reconciled =
              notebook && versionAtStart
                ? await reconcileAnnotationWithBackend(
                    notebook.id,
                    updated,
                    updated.documentId,
                    versionAtStart,
                  )
                : null;
            let needsBackendRefresh = false;
            set((state) => {
              const final = reconciled
                ? resolveAnnotationForState(state, reconciled)
                : { annotation: updated, stale: false };
              needsBackendRefresh = final.stale;
              // Always keep an in-flight delete's rollback snapshot up to date, merging only
              // the fields owned by patch writes (note/color/style) so concurrent re-anchors
              // cannot be overwritten by a late note response (#125, #181).
              const pendingDelete = pendingDeletes.get(annotationId);
              if (pendingDelete) {
                pendingDelete.snapshot = mergePatchFields(pendingDelete.snapshot, final.annotation);
              }
              const current = state.annotations.find((candidate) => candidate.id === annotationId);
              if (current) {
                return {
                  annotations: state.annotations.map((candidate) =>
                    candidate.id === annotationId
                      ? mergePatchFields(candidate, final.annotation)
                      : candidate,
                  ),
                };
              }
              const inHistory = state.deletedAnnotationHistory.some(
                (entry) => entry.annotation.id === annotationId,
              );
              if (!inHistory) return state;
              return {
                deletedAnnotationHistory: state.deletedAnnotationHistory.map((entry) =>
                  entry.annotation.id === annotationId
                    ? { ...entry, annotation: mergePatchFields(entry.annotation, final.annotation) }
                    : entry,
                ),
              };
            });
            succeeded = true;
            if (needsBackendRefresh) {
              const notebookId = get().notebook?.id ?? updated.notebookId;
              await refreshAnnotationLocationFromBackend(
                notebookId,
                annotationId,
                updated.documentId,
              );
            }
          });
          return succeeded;
        };
        const previous = pendingAnnotationUpdates.get(annotationId);
        const next: Promise<boolean> = previous ? previous.settled.then(run, run) : run();
        const settled = next.then(
          () => undefined,
          () => undefined,
        );
        let noteWrite: LatestNoteWrite | null = null;
        if (patch.note !== null) {
          noteWriteSeq += 1;
          noteWrite = { seq: noteWriteSeq, result: next, settled: false };
          latestNoteWrites.set(annotationId, noteWrite);
        }
        const entry: PendingAnnotationUpdate = {
          settled,
          // A newer note write supersedes any earlier queued note write's sequence;
          // a color/style-only patch preserves the prior active chain's note sequence (#124).
          noteSeq: noteWrite ? noteWrite.seq : (previous?.noteSeq ?? null),
        };
        pendingAnnotationUpdates.set(annotationId, entry);
        try {
          return await next;
        } finally {
          if (noteWrite) noteWrite.settled = true;
          if (pendingAnnotationUpdates.get(annotationId) === entry) {
            pendingAnnotationUpdates.delete(annotationId);
          }
        }
      },

      async reanchorAnnotation(annotationId, anchor, locationLabel, expectedFileHash, excerptText) {
        const updatedExcerptText = excerptText !== undefined && excerptText !== null;
        const mergeReanchorFields = (current: Annotation, updated: Annotation): Annotation => ({
          ...current,
          anchor: updated.anchor,
          locationLabel: updated.locationLabel ?? null,
          sourceFileHash: updated.sourceFileHash ?? null,
          ...(updatedExcerptText ? { excerptText: updated.excerptText } : {}),
        });
        const run = async (): Promise<boolean> => {
          const { annotations, deletedAnnotationHistory } = get();
          const existing =
            annotations.find((candidate) => candidate.id === annotationId) ??
            pendingDeletes.get(annotationId)?.snapshot ??
            deletedAnnotationHistory.find((entry) => entry.annotation.id === annotationId)
              ?.annotation;
          if (!existing) return false;
          const documentId = existing.documentId;
          const versionAtStart = getDocumentVersion(documentId);
          let succeeded = false;
          await guarded(async () => {
            const updated = await backend.reanchorAnnotation({
              annotationId,
              anchor,
              locationLabel,
              expectedFileHash,
              ...(updatedExcerptText ? { excerptText } : {}),
            });
            const notebook = get().notebook;
            const reconciled = notebook
              ? await reconcileAnnotationWithBackend(
                  notebook.id,
                  updated,
                  documentId,
                  versionAtStart,
                )
              : null;
            let needsBackendRefresh = false;
            set((state) => {
              const final = reconciled
                ? resolveAnnotationForState(state, reconciled)
                : { annotation: updated, stale: false };
              needsBackendRefresh = final.stale;
              const pendingDelete = pendingDeletes.get(annotationId);
              if (pendingDelete) {
                pendingDelete.snapshot = mergeReanchorFields(
                  pendingDelete.snapshot,
                  final.annotation,
                );
              }
              const currentDoc = state.documents.find((doc) => doc.id === documentId);
              const report = state.anchorVerificationByDocumentId[documentId];
              let nextVerifications = state.anchorVerificationByDocumentId;
              if (
                report &&
                currentDoc &&
                report.fileHash === currentDoc.fileHash &&
                final.annotation.sourceFileHash === currentDoc.fileHash
              ) {
                nextVerifications = {
                  ...state.anchorVerificationByDocumentId,
                  [documentId]: {
                    ...report,
                    mismatchedAnnotationIds: report.mismatchedAnnotationIds.filter(
                      (id) => id !== annotationId,
                    ),
                    matchedAnnotationIds: report.matchedAnnotationIds.includes(annotationId)
                      ? report.matchedAnnotationIds
                      : [...report.matchedAnnotationIds, annotationId],
                  },
                };
              }
              const current = state.annotations.find((candidate) => candidate.id === annotationId);
              if (current) {
                const merged = mergeReanchorFields(current, final.annotation);
                // Keep any pending jump for this annotation aligned with its newly committed
                // anchor so a reader never pairs the new verification status with old coordinates (#181).
                const nextJumpRequest =
                  state.jumpRequest && state.jumpRequest.annotationId === annotationId
                    ? {
                        ...state.jumpRequest,
                        nonce: ++jumpNonce,
                        anchor: merged.anchor,
                      }
                    : state.jumpRequest;
                return {
                  annotations: state.annotations.map((candidate) =>
                    candidate.id === annotationId ? merged : candidate,
                  ),
                  anchorVerificationByDocumentId: nextVerifications,
                  jumpRequest: nextJumpRequest,
                };
              }
              const inHistory = state.deletedAnnotationHistory.some(
                (entry) => entry.annotation.id === annotationId,
              );
              if (!inHistory) {
                return { anchorVerificationByDocumentId: nextVerifications };
              }
              return {
                deletedAnnotationHistory: state.deletedAnnotationHistory.map((entry) =>
                  entry.annotation.id === annotationId
                    ? {
                        ...entry,
                        annotation: mergeReanchorFields(entry.annotation, final.annotation),
                      }
                    : entry,
                ),
                anchorVerificationByDocumentId: nextVerifications,
              };
            });
            succeeded = true;
            if (needsBackendRefresh) {
              const notebookId = get().notebook?.id ?? updated.notebookId;
              await refreshAnnotationLocationFromBackend(notebookId, annotationId, documentId);
            }
          });
          return succeeded;
        };
        // Enlist re-anchoring in the same per-annotation write queue as `updateAnnotation`
        // so note/color saves, re-anchors, and deletes execute cleanly without clobbering (#181).
        const previous = pendingAnnotationUpdates.get(annotationId);
        const next: Promise<boolean> = previous ? previous.settled.then(run, run) : run();
        const settled = next.then(
          () => undefined,
          () => undefined,
        );
        const entry: PendingAnnotationUpdate = {
          settled,
          noteSeq: previous?.noteSeq ?? null,
        };
        pendingAnnotationUpdates.set(annotationId, entry);
        try {
          return await next;
        } finally {
          if (pendingAnnotationUpdates.get(annotationId) === entry) {
            pendingAnnotationUpdates.delete(annotationId);
          }
        }
      },

      async removeAnnotation(annotationId) {
        // Hold off deletion while this annotation is being promoted to a MindMap card so
        // card-source confirmation cannot be skipped and no stale card link is applied (#124).
        if (get().excerptingAnnotationIds.includes(annotationId)) return;
        const removed = get().annotations.find((annotation) => annotation.id === annotationId);
        if (!removed) return;
        const versionAtStart = getDocumentVersion(removed.documentId);
        const priorUpdates = pendingAnnotationUpdates.get(annotationId);
        const removedFromCards = new Map(
          get()
            .cards.filter((card) => card.annotationIds.includes(annotationId))
            .map((card) => [card.id, card.annotationIds.indexOf(annotationId)]),
        );
        const opId = ++deletionOpSeq;
        set((state) => {
          const undoableDeletions: UndoableDeletion[] = [
            ...state.undoableDeletions,
            { opId, kind: 'annotation', targetId: annotationId, documentId: removed.documentId },
          ];
          return {
            annotations: state.annotations.filter((annotation) => annotation.id !== annotationId),
            deletedAnnotationHistory: [
              ...state.deletedAnnotationHistory,
              { annotation: removed, opId },
            ],
            undoableDeletions,
            deletionOrder: undoableDeletions.map((entry) => entry.kind),
            anchorVerificationByDocumentId: stripIdFromVerificationReport(
              state.anchorVerificationByDocumentId,
              removed.documentId,
              'annotation',
              annotationId,
            ),
            cards: state.cards.map((card) =>
              removedFromCards.has(card.id)
                ? {
                    ...card,
                    annotationIds: card.annotationIds.filter((id) => id !== annotationId),
                  }
                : card,
            ),
          };
        });
        const pendingDelete: PendingAnnotationDelete = {
          promise: Promise.resolve(),
          snapshot: removed,
        };
        const deleting = guarded(
          async () => {
            // Drain any queued edits for this annotation before soft-deleting it so those
            // edits persist and survive a subsequent Undo (#125).
            if (priorUpdates) await priorUpdates.settled;
            await backend.deleteAnnotation(annotationId);
            set((state) => ({
              lastConfirmedDeletionOpId: Math.max(state.lastConfirmedDeletionOpId, opId),
            }));
          },
          () => {
            set((state) => {
              const latestRemoved = pendingDelete.snapshot;
              const restoredAnnotation = hasStateDocumentContentChanged(
                state,
                latestRemoved.documentId,
                versionAtStart,
              )
                ? { ...latestRemoved, locationLabel: null }
                : latestRemoved;
              const undoableDeletions = removeUndoableDeletion(state.undoableDeletions, opId);
              const wasInHistory = state.deletedAnnotationHistory.some(
                (entry) => entry.opId === opId || entry.annotation.id === removed.id,
              );
              return {
                annotations: state.annotations.some((a) => a.id === restoredAnnotation.id)
                  ? state.annotations
                  : [...state.annotations, restoredAnnotation],
                deletedAnnotationHistory: wasInHistory
                  ? state.deletedAnnotationHistory.filter(
                      (entry) => entry.opId !== opId && entry.annotation.id !== removed.id,
                    )
                  : state.deletedAnnotationHistory,
                undoableDeletions,
                deletionOrder: undoableDeletions.map((entry) => entry.kind),
                cards: state.cards.map((card) => {
                  const index = removedFromCards.get(card.id);
                  if (index === undefined || card.annotationIds.includes(annotationId)) return card;
                  const annotationIds = [...card.annotationIds];
                  annotationIds.splice(Math.min(index, annotationIds.length), 0, annotationId);
                  return { ...card, annotationIds };
                }),
              };
            });
          },
        );
        pendingDelete.promise = deleting;
        pendingDeletes.set(annotationId, pendingDelete);
        await deleting;
        if (pendingDeletes.get(annotationId) === pendingDelete) {
          pendingDeletes.delete(annotationId);
        }
      },

      async undoRemoveAnnotation(requestedOpId, requestedDocumentId) {
        const initial = get();
        let entryOpId: number | null = null;
        let historyIndex = -1;
        if (requestedOpId !== undefined) {
          const matching = initial.undoableDeletions.find(
            (entry) =>
              entry.opId === requestedOpId &&
              entry.kind === 'annotation' &&
              (requestedDocumentId === undefined ||
                resolveAnnotationDeletionDocumentId(entry, initial.deletedAnnotationHistory) ===
                  requestedDocumentId),
          );
          if (!matching) return null;
          entryOpId = matching.opId;
          for (let index = initial.deletedAnnotationHistory.length - 1; index >= 0; index -= 1) {
            const candidate = initial.deletedAnnotationHistory[index];
            if (
              candidate &&
              (requestedDocumentId === undefined ||
                candidate.annotation.documentId === requestedDocumentId) &&
              (candidate.opId === matching.opId || candidate.annotation.id === matching.targetId)
            ) {
              historyIndex = index;
              break;
            }
          }
        } else {
          for (let index = initial.undoableDeletions.length - 1; index >= 0; index -= 1) {
            const candidate = initial.undoableDeletions[index];
            if (
              candidate?.kind === 'annotation' &&
              (requestedDocumentId === undefined ||
                resolveAnnotationDeletionDocumentId(candidate, initial.deletedAnnotationHistory) ===
                  requestedDocumentId)
            ) {
              entryOpId = candidate.opId;
              for (let h = initial.deletedAnnotationHistory.length - 1; h >= 0; h -= 1) {
                const snap = initial.deletedAnnotationHistory[h];
                if (
                  snap &&
                  (requestedDocumentId === undefined ||
                    snap.annotation.documentId === requestedDocumentId) &&
                  (snap.opId === candidate.opId || snap.annotation.id === candidate.targetId)
                ) {
                  historyIndex = h;
                  break;
                }
              }
              break;
            }
          }
          if (historyIndex === -1 && initial.deletedAnnotationHistory.length > 0) {
            for (let h = initial.deletedAnnotationHistory.length - 1; h >= 0; h -= 1) {
              const snap = initial.deletedAnnotationHistory[h];
              if (
                snap &&
                (requestedDocumentId === undefined ||
                  snap.annotation.documentId === requestedDocumentId)
              ) {
                historyIndex = h;
                break;
              }
            }
          }
        }
        if (historyIndex === -1) return null;
        const last = initial.deletedAnnotationHistory[historyIndex]!;
        const annotationId = last.annotation.id;
        const documentId = last.annotation.documentId;
        const versionAtStart = getDocumentVersion(documentId);
        const pendingDelete = pendingDeletes.get(annotationId);
        const effectiveOpId = entryOpId ?? last.opId ?? null;
        set((state) => {
          const undoableDeletions =
            effectiveOpId !== null
              ? removeUndoableDeletion(state.undoableDeletions, effectiveOpId)
              : state.undoableDeletions;
          return {
            deletedAnnotationHistory: state.deletedAnnotationHistory.filter(
              (_entry, index) => index !== historyIndex,
            ),
            undoableDeletions,
            deletionOrder:
              effectiveOpId !== null
                ? undoableDeletions.map((entry) => entry.kind)
                : withoutLastDeletion(state.deletionOrder, 'annotation'),
          };
        });
        await pendingDelete?.promise;
        // The delete failed and was rolled back: the highlight is already back.
        if (get().annotations.some((annotation) => annotation.id === annotationId)) return null;

        // Core restores the original row, so the id, the capture, and the cards that
        // cite it all come back, and the card's jump link works again (#97).
        let restored: Annotation | null = null;
        await guarded(
          async () => {
            const result = await backend.restoreAnnotation(annotationId);
            const notebookId = get().notebook?.id ?? result.annotation.notebookId;
            const reconciled = await reconcileAnnotationWithBackend(
              notebookId,
              result.annotation,
              documentId,
              versionAtStart,
            );
            const restoredCards = new Map(result.cards.map((card) => [card.id, card]));
            let needsBackendRefresh = false;
            set((state) => {
              const final = resolveAnnotationForState(state, reconciled);
              restored = final.annotation;
              needsBackendRefresh = final.stale;
              return {
                annotations: state.annotations.some((a) => a.id === final.annotation.id)
                  ? state.annotations
                  : [...state.annotations, final.annotation],
                cards: state.cards.map((card) => {
                  const restoredCard = restoredCards.get(card.id);
                  return restoredCard
                    ? { ...card, annotationIds: restoredCard.annotationIds }
                    : card;
                }),
              };
            });
            if (needsBackendRefresh) {
              const refreshed = await refreshAnnotationLocationFromBackend(
                notebookId,
                result.annotation.id,
                documentId,
              );
              if (refreshed) restored = refreshed;
            }
          },
          () => {
            set((state) => {
              const baseAnnotation = pendingDelete?.snapshot ?? last.annotation;
              const rolledBackBase: DeletedAnnotationSnapshot = hasStateDocumentContentChanged(
                state,
                documentId,
                versionAtStart,
              )
                ? { ...last, annotation: { ...baseAnnotation, locationLabel: null } }
                : { ...last, annotation: baseAnnotation };
              const rolledBack: DeletedAnnotationSnapshot =
                effectiveOpId !== null
                  ? { ...rolledBackBase, opId: effectiveOpId }
                  : rolledBackBase;
              const undoableDeletions: UndoableDeletion[] =
                effectiveOpId !== null
                  ? insertUndoableDeletionByOpId(state.undoableDeletions, {
                      opId: effectiveOpId,
                      kind: 'annotation',
                      targetId: annotationId,
                      documentId,
                    })
                  : state.undoableDeletions;
              return {
                deletedAnnotationHistory: insertHistoryByOpId(
                  state.deletedAnnotationHistory,
                  rolledBack,
                ),
                undoableDeletions,
                deletionOrder:
                  effectiveOpId !== null
                    ? undoableDeletions.map((entry) => entry.kind)
                    : [...state.deletionOrder, 'annotation'],
              };
            });
          },
        );
        return restored;
      },

      jumpToAnnotation(annotationId) {
        const { annotations, documents } = get();
        const annotation = annotations.find((candidate) => candidate.id === annotationId);
        if (!annotation) return;

        if (!documents.some((document) => document.id === annotation.documentId)) {
          set({ error: 'The source document for this annotation is no longer available.' });
          return;
        }
        if (isDocumentLocked(annotation.documentId)) return;

        jumpNonce += 1;
        set((state) => ({
          openDocumentIds: state.openDocumentIds.includes(annotation.documentId)
            ? state.openDocumentIds
            : [...state.openDocumentIds, annotation.documentId],
          closedDocumentIds: withoutClosed(state.closedDocumentIds, annotation.documentId),
          activeDocumentId: annotation.documentId,
          selection: state.activeDocumentId === annotation.documentId ? state.selection : null,
          jumpRequest: {
            nonce: jumpNonce,
            documentId: annotation.documentId,
            annotationId: annotation.id,
            anchor: annotation.anchor,
          },
        }));
        persistSession();
        void checkDocumentSource(annotation.documentId);
      },

      jumpToNode(nodeId, annotationId) {
        const { nodes, cards, annotations, documents } = get();
        const node = nodes.find((candidate) => candidate.id === nodeId);
        const card = node && cards.find((candidate) => candidate.id === node.cardId);
        const targetId = annotationId ?? card?.annotationIds[0];
        const annotation = annotations.find((candidate) => candidate.id === targetId);
        if (!annotation) return;

        if (!documents.some((document) => document.id === annotation.documentId)) {
          set({ error: 'The source document for this card is no longer available.' });
          return;
        }
        if (isDocumentLocked(annotation.documentId)) return;

        jumpNonce += 1;
        set((state) => ({
          openDocumentIds: state.openDocumentIds.includes(annotation.documentId)
            ? state.openDocumentIds
            : [...state.openDocumentIds, annotation.documentId],
          closedDocumentIds: withoutClosed(state.closedDocumentIds, annotation.documentId),
          activeDocumentId: annotation.documentId,
          selection: state.activeDocumentId === annotation.documentId ? state.selection : null,
          jumpRequest: {
            nonce: jumpNonce,
            documentId: annotation.documentId,
            annotationId: annotation.id,
            anchor: annotation.anchor,
          },
        }));
        persistSession();
        void checkDocumentSource(annotation.documentId);
      },

      completeJump(nonce) {
        // A newer jump may already be pending; never clear that one.
        if (get().jumpRequest?.nonce === nonce) set({ jumpRequest: null });
      },

      selectNode: (nodeId) =>
        set((state) => ({
          selectedNodeId: nodeId,
          nestingTargetNodeId: nodeId,
          nestingTargetNonce: state.nestingTargetNonce + 1,
        })),

      setSelectedNode: (nodeId) => set({ selectedNodeId: nodeId }),

      setNestingTarget(nodeId) {
        set((state) => {
          const target =
            nodeId !== null && state.nodes.some((candidate) => candidate.id === nodeId)
              ? nodeId
              : null;
          return {
            nestingTargetNodeId: target,
            nestingTargetNonce: state.nestingTargetNonce + 1,
          };
        });
      },

      revealNode(nodeId, parentTitle) {
        revealNonce += 1;
        set({
          selectedNodeId: nodeId,
          revealRequest: {
            nonce: revealNonce,
            nodeId,
            ...(parentTitle ? { parentTitle } : {}),
          },
        });
      },

      completeReveal(nonce) {
        // A newer reveal may already be pending; never clear that one.
        if (get().revealRequest?.nonce === nonce) set({ revealRequest: null });
      },

      inspectNode(nodeId, focusField) {
        inspectNonce += 1;
        set({
          selectedNodeId: nodeId,
          inspectRequest: {
            nonce: inspectNonce,
            nodeId,
            ...(focusField !== undefined ? { focusField } : {}),
          },
        });
      },

      completeInspect(nonce) {
        if (get().inspectRequest?.nonce === nonce) set({ inspectRequest: null });
      },

      reportNodeSizes(sizes) {
        set((state) => {
          let changed = false;
          let next: Record<string, NodeSize> | null = null;
          for (const [nodeId, size] of Object.entries(sizes)) {
            if (
              !Number.isFinite(size.width) ||
              !Number.isFinite(size.height) ||
              size.width <= 0 ||
              size.height <= 0
            ) {
              continue;
            }
            const existing = state.nodeSizes[nodeId];
            if (existing && existing.width === size.width && existing.height === size.height) {
              continue;
            }
            next ??= { ...state.nodeSizes };
            next[nodeId] = { width: size.width, height: size.height };
            changed = true;
          }
          return changed && next ? { nodeSizes: next } : state;
        });
      },

      dragNode(nodeId, posX, posY) {
        set((state) => ({
          nodes: state.nodes.map((node) => (node.id === nodeId ? { ...node, posX, posY } : node)),
        }));
      },

      async commitNodeLayout(nodeId, position) {
        const node = get().nodes.find((candidate) => candidate.id === nodeId);
        if (!node) return;
        const posX = position?.posX ?? node.posX;
        const posY = position?.posY ?? node.posY;
        const { isCollapsed } = node;
        await guarded(() => backend.updateNodeLayout(nodeId, { posX, posY, isCollapsed }));
      },

      async connectNodes(sourceNodeId, targetNodeId) {
        await enqueueCardGraphOp(async () => {
          const { notebook } = get();
          if (!notebook) return;
          await guarded(async () => {
            const edge = await backend.createEdge(notebook.id, sourceNodeId, targetNodeId, null);
            set((state) => ({
              edges: state.edges.some((candidate) => candidate.id === edge.id)
                ? state.edges
                : [...state.edges, edge],
            }));
          });
        });
      },

      async removeEdge(edgeId) {
        if (!get().edges.some((candidate) => candidate.id === edgeId)) return;
        for (const existing of edgeDeleteOps.values()) {
          if (
            existing.edgeId === edgeId &&
            existing.status === 'pending' &&
            !existing.claimedByUndo
          )
            return;
        }

        // Register synchronously on enqueue so Edit ▸ Undo Delete Link, Cmd/Ctrl+Z,
        // and command routing see this queued deletion before `cardGraphQueue` reaches it (#183).
        const opId = ++deletionOpSeq;
        const op: EdgeDeleteOp = {
          opId,
          edgeId,
          status: 'pending',
          snapshot: null,
          claimedByUndo: false,
        };
        edgeDeleteOps.set(opId, op);
        set((state) => {
          const undoableDeletions: UndoableDeletion[] = [
            ...state.undoableDeletions,
            { opId, kind: 'edge', targetId: edgeId },
          ];
          return {
            undoableDeletions,
            deletionOrder: undoableDeletions.map((entry) => entry.kind),
          };
        });

        const run = async () => {
          const current = get();
          const removedEdge = current.edges.find((candidate) => candidate.id === edgeId);
          if (!removedEdge) {
            op.status = 'noop';
            set((state) => {
              const undoableDeletions = removeUndoableDeletion(state.undoableDeletions, opId);
              return {
                undoableDeletions,
                deletionOrder: undoableDeletions.map((entry) => entry.kind),
              };
            });
            if (!op.claimedByUndo) edgeDeleteOps.delete(opId);
            return;
          }

          const targetNode = current.nodes.find(
            (candidate) => candidate.id === removedEdge.targetNodeId,
          );
          const unnestedNodeId =
            targetNode?.parentNodeId === removedEdge.sourceNodeId ? targetNode.id : null;
          const snapshot: DeletedEdgeSnapshot = {
            edge: removedEdge,
            unnestedNodeId,
            opId,
            pending: true,
          };
          op.snapshot = snapshot;

          set((state) => ({
            edges: state.edges.filter((edge) => edge.id !== edgeId),
            nodes:
              unnestedNodeId !== null
                ? state.nodes.map((node) =>
                    node.id === unnestedNodeId ? { ...node, parentNodeId: null } : node,
                  )
                : state.nodes,
            deletedEdgeHistory: op.claimedByUndo
              ? state.deletedEdgeHistory
              : insertHistoryByOpId(state.deletedEdgeHistory, snapshot),
          }));

          let deletedOk = false;
          await guarded(
            async () => {
              await backend.deleteEdge(edgeId);
              deletedOk = true;
            },
            () => {
              op.status = 'failed';
              set((state) => {
                const undoableDeletions = removeUndoableDeletion(state.undoableDeletions, opId);
                return {
                  edges: state.edges.some((e) => e.id === removedEdge.id)
                    ? state.edges
                    : [...state.edges, removedEdge],
                  nodes:
                    unnestedNodeId !== null
                      ? state.nodes.map((node) =>
                          node.id === unnestedNodeId && node.parentNodeId === null
                            ? { ...node, parentNodeId: removedEdge.sourceNodeId }
                            : node,
                        )
                      : state.nodes,
                  deletedEdgeHistory: state.deletedEdgeHistory.filter(
                    (entry) => entry.opId !== opId && entry.edge.id !== removedEdge.id,
                  ),
                  undoableDeletions,
                  deletionOrder: undoableDeletions.map((entry) => entry.kind),
                };
              });
              if (!op.claimedByUndo) edgeDeleteOps.delete(opId);
            },
          );
          if (deletedOk) {
            op.status = 'deleted';
            const confirmedSnapshot: DeletedEdgeSnapshot = {
              edge: removedEdge,
              unnestedNodeId,
              opId,
            };
            op.snapshot = confirmedSnapshot;
            set((state) => ({
              lastConfirmedDeletionOpId: Math.max(state.lastConfirmedDeletionOpId, opId),
              deletedEdgeHistory: state.deletedEdgeHistory.some((entry) => entry.opId === opId)
                ? state.deletedEdgeHistory.map((entry) =>
                    entry.opId === opId ? confirmedSnapshot : entry,
                  )
                : state.deletedEdgeHistory,
            }));
          }
        };

        await enqueueCardGraphOp(run);
      },

      async undoRemoveEdge(requestedOpId) {
        const initial = get();
        let targetEntry: UndoableDeletion | null = null;
        if (requestedOpId !== undefined) {
          targetEntry =
            initial.undoableDeletions.find(
              (entry) => entry.opId === requestedOpId && entry.kind === 'edge',
            ) ?? null;
          if (!targetEntry) return null;
        } else {
          for (let index = initial.undoableDeletions.length - 1; index >= 0; index -= 1) {
            const candidate = initial.undoableDeletions[index];
            if (candidate?.kind === 'edge') {
              targetEntry = candidate;
              break;
            }
          }
        }

        const legacySnapshot =
          targetEntry === null ? (initial.deletedEdgeHistory.at(-1) ?? null) : null;
        if (targetEntry === null && legacySnapshot === null) return null;

        const edgeId = targetEntry ? targetEntry.targetId : legacySnapshot!.edge.id;
        const opId = targetEntry ? targetEntry.opId : (legacySnapshot?.opId ?? null);
        const trackedOp = opId !== null ? (edgeDeleteOps.get(opId) ?? null) : null;
        if (trackedOp) {
          trackedOp.claimedByUndo = true;
        }

        set((state) => {
          const undoableDeletions =
            opId !== null
              ? removeUndoableDeletion(state.undoableDeletions, opId)
              : state.undoableDeletions;
          return {
            deletedEdgeHistory: state.deletedEdgeHistory.filter((entry) =>
              opId !== null ? entry.opId !== opId : entry !== legacySnapshot,
            ),
            undoableDeletions,
            deletionOrder:
              opId !== null
                ? undoableDeletions.map((entry) => entry.kind)
                : withoutLastDeletion(state.deletionOrder, 'edge'),
          };
        });

        let restored: RestoredEdge | null = null;
        const run = async () => {
          if (trackedOp) {
            if (trackedOp.status !== 'deleted') {
              edgeDeleteOps.delete(trackedOp.opId);
              return;
            }
          } else if (get().edges.some((edge) => edge.id === edgeId)) {
            return;
          }

          const rollbackSnapshot = trackedOp?.snapshot ?? legacySnapshot;
          await guarded(
            async () => {
              const result = await backend.restoreEdge(edgeId);
              restored = result;
              if (trackedOp) edgeDeleteOps.delete(trackedOp.opId);
              const reparentedNode = result.reparentedNode;
              // Merge only `parentNodeId` from the restore response so concurrent
              // card drags or collapse toggles made while Undo was in flight are preserved.
              set((state) => ({
                edges: state.edges.some((edge) => edge.id === result.edge.id)
                  ? state.edges.map((edge) => (edge.id === result.edge.id ? result.edge : edge))
                  : [...state.edges, result.edge],
                nodes: reparentedNode
                  ? state.nodes.map((node) =>
                      node.id === reparentedNode.id
                        ? { ...node, parentNodeId: reparentedNode.parentNodeId }
                        : node,
                    )
                  : state.nodes,
              }));
            },
            () => {
              if (trackedOp) trackedOp.claimedByUndo = false;
              set((state) => {
                const undoableDeletions: UndoableDeletion[] =
                  opId !== null
                    ? insertUndoableDeletionByOpId(state.undoableDeletions, {
                        opId,
                        kind: 'edge',
                        targetId: edgeId,
                      })
                    : state.undoableDeletions;
                const rollbackEntry =
                  rollbackSnapshot && opId !== null && rollbackSnapshot.opId !== opId
                    ? { ...rollbackSnapshot, opId }
                    : rollbackSnapshot;
                return {
                  deletedEdgeHistory: rollbackEntry
                    ? insertHistoryByOpId(state.deletedEdgeHistory, rollbackEntry)
                    : state.deletedEdgeHistory,
                  undoableDeletions,
                  deletionOrder:
                    opId !== null
                      ? undoableDeletions.map((entry) => entry.kind)
                      : [...state.deletionOrder, 'edge'],
                };
              });
            },
          );
        };

        await enqueueCardGraphOp(run);
        return restored;
      },

      async updateCard(cardId, patch) {
        let saved = false;
        await guarded(async () => {
          const card = await backend.updateCard(cardId, patch);
          saved = true;
          // CardPatch never edits annotationIds; keeping the store's links avoids
          // clobbering concurrent delete/restore updates with an older snapshot (#97).
          set((state) => ({
            cards: state.cards.map((candidate) =>
              candidate.id === cardId
                ? { ...card, annotationIds: candidate.annotationIds }
                : candidate,
            ),
          }));
        });
        return saved;
      },

      async removeCard(cardId) {
        if (!get().cards.some((candidate) => candidate.id === cardId)) return;
        for (const existing of cardDeleteOps.values()) {
          if (
            existing.cardId === cardId &&
            existing.status === 'pending' &&
            !existing.claimedByUndo
          )
            return;
        }

        // Register a subscribable undoable record immediately on enqueue so Edit ▸ Undo,
        // Cmd/Ctrl+Z, and command routing see this queued deletion before `cardGraphQueue`
        // reaches it (#186).
        const opId = ++deletionOpSeq;
        const op: CardDeleteOp = {
          opId,
          cardId,
          status: 'pending',
          snapshot: null,
          claimedByUndo: false,
        };
        cardDeleteOps.set(opId, op);
        set((state) => {
          const undoableDeletions: UndoableDeletion[] = [
            ...state.undoableDeletions,
            { opId, kind: 'card', targetId: cardId },
          ];
          return {
            undoableDeletions,
            deletionOrder: undoableDeletions.map((entry) => entry.kind),
          };
        });

        const run = async () => {
          // Flush any pending Inspector edits first so Undo preserves them and no stale
          // `updateCard` races with the deletion (#116, #117).
          if (hasPendingBeforeCloseFlush()) {
            await flushBeforeClose();
          }
          const current = get();
          const removedCard = current.cards.find((candidate) => candidate.id === cardId);
          if (!removedCard) {
            op.status = 'noop';
            set((state) => {
              const undoableDeletions = removeUndoableDeletion(state.undoableDeletions, opId);
              return {
                undoableDeletions,
                deletionOrder: undoableDeletions.map((entry) => entry.kind),
              };
            });
            if (!op.claimedByUndo) cardDeleteOps.delete(opId);
            return;
          }

          const removedNodes = current.nodes.filter((node) => node.cardId === cardId);
          const removedNodeIds = new Set(removedNodes.map((node) => node.id));
          const removedEdges = current.edges.filter(
            (edge) =>
              removedNodeIds.has(edge.sourceNodeId) || removedNodeIds.has(edge.targetNodeId),
          );
          const removedEdgeIds = new Set(removedEdges.map((edge) => edge.id));
          const childParentLinks: Array<[string, string]> = [];
          for (const node of current.nodes) {
            if (
              !removedNodeIds.has(node.id) &&
              node.parentNodeId !== null &&
              removedNodeIds.has(node.parentNodeId)
            ) {
              childParentLinks.push([node.id, node.parentNodeId]);
            }
          }
          const rerootedIds = new Set(childParentLinks.map(([childId]) => childId));

          const snapshot: DeletedCardSnapshot = {
            card: removedCard,
            nodes: removedNodes,
            edges: removedEdges,
            childParentLinks,
            opId,
          };
          op.snapshot = snapshot;

          set((state) => ({
            cards: state.cards.filter((candidate) => candidate.id !== cardId),
            nodes: state.nodes
              .filter((node) => !removedNodeIds.has(node.id))
              .map((node) => (rerootedIds.has(node.id) ? { ...node, parentNodeId: null } : node)),
            edges: state.edges.filter((edge) => !removedEdgeIds.has(edge.id)),
            selectedNodeId:
              state.selectedNodeId !== null && removedNodeIds.has(state.selectedNodeId)
                ? null
                : state.selectedNodeId,
            nestingTargetNodeId:
              state.nestingTargetNodeId !== null && removedNodeIds.has(state.nestingTargetNodeId)
                ? null
                : state.nestingTargetNodeId,
            nestingTargetNonce:
              state.nestingTargetNodeId !== null && removedNodeIds.has(state.nestingTargetNodeId)
                ? state.nestingTargetNonce + 1
                : state.nestingTargetNonce,
            revealRequest:
              state.revealRequest && removedNodeIds.has(state.revealRequest.nodeId)
                ? null
                : state.revealRequest,
            inspectRequest:
              state.inspectRequest && removedNodeIds.has(state.inspectRequest.nodeId)
                ? null
                : state.inspectRequest,
            nodeSizes: Object.fromEntries(
              Object.entries(state.nodeSizes).filter(([nodeId]) => !removedNodeIds.has(nodeId)),
            ),
            deletedCardHistory: op.claimedByUndo
              ? state.deletedCardHistory
              : [...state.deletedCardHistory, snapshot],
          }));

          let deletedOk = false;
          await guarded(
            async () => {
              await backend.deleteCard(cardId);
              deletedOk = true;
            },
            () => {
              op.status = 'failed';
              const parentByChild = new Map(childParentLinks);
              set((state) => {
                const undoableDeletions = removeUndoableDeletion(state.undoableDeletions, opId);
                return {
                  cards: state.cards.some((c) => c.id === removedCard.id)
                    ? state.cards
                    : [...state.cards, removedCard],
                  nodes: [
                    ...state.nodes.map((node) => {
                      const formerParent = parentByChild.get(node.id);
                      return formerParent !== undefined && node.parentNodeId === null
                        ? { ...node, parentNodeId: formerParent }
                        : node;
                    }),
                    ...removedNodes.filter(
                      (n) => !state.nodes.some((existing) => existing.id === n.id),
                    ),
                  ],
                  edges: [
                    ...state.edges,
                    ...removedEdges.filter(
                      (e) => !state.edges.some((existing) => existing.id === e.id),
                    ),
                  ],
                  deletedCardHistory: state.deletedCardHistory.filter(
                    (entry) => entry.opId !== opId && entry.card.id !== removedCard.id,
                  ),
                  undoableDeletions,
                  deletionOrder: undoableDeletions.map((entry) => entry.kind),
                };
              });
              if (!op.claimedByUndo) cardDeleteOps.delete(opId);
            },
          );
          if (deletedOk) {
            op.status = 'deleted';
            set((state) => ({
              lastConfirmedDeletionOpId: Math.max(state.lastConfirmedDeletionOpId, opId),
            }));
          }
        };

        await enqueueCardGraphOp(run);
      },

      async undoRemoveCard(requestedOpId) {
        const initial = get();
        let targetEntry: UndoableDeletion | null = null;
        if (requestedOpId !== undefined) {
          targetEntry =
            initial.undoableDeletions.find(
              (entry) => entry.opId === requestedOpId && entry.kind === 'card',
            ) ?? null;
          if (!targetEntry) return null;
        } else {
          for (let index = initial.undoableDeletions.length - 1; index >= 0; index -= 1) {
            const candidate = initial.undoableDeletions[index];
            if (candidate?.kind === 'card') {
              targetEntry = candidate;
              break;
            }
          }
        }

        const legacySnapshot =
          targetEntry === null ? (initial.deletedCardHistory.at(-1) ?? null) : null;
        if (targetEntry === null && legacySnapshot === null) return null;

        const cardId = targetEntry ? targetEntry.targetId : legacySnapshot!.card.id;
        const opId = targetEntry ? targetEntry.opId : (legacySnapshot?.opId ?? null);
        const trackedOp = opId !== null ? (cardDeleteOps.get(opId) ?? null) : null;
        if (trackedOp) {
          trackedOp.claimedByUndo = true;
        }

        // Lock this exact deletion synchronously so no second Undo or highlight Undo can
        // claim or overtake it while waiting in `cardGraphQueue` (#186).
        set((state) => {
          const undoableDeletions =
            opId !== null
              ? removeUndoableDeletion(state.undoableDeletions, opId)
              : state.undoableDeletions;
          return {
            deletedCardHistory: state.deletedCardHistory.filter((entry) =>
              opId !== null ? entry.opId !== opId : entry !== legacySnapshot,
            ),
            undoableDeletions,
            deletionOrder:
              opId !== null
                ? undoableDeletions.map((entry) => entry.kind)
                : withoutLastDeletion(state.deletionOrder, 'card'),
          };
        });

        let restored: RestoredCard | null = null;
        const run = async () => {
          if (trackedOp) {
            if (trackedOp.status !== 'deleted') {
              // The paired delete failed and rolled back (or was a no-op): nothing to restore.
              cardDeleteOps.delete(trackedOp.opId);
              return;
            }
          } else if (get().cards.some((card) => card.id === cardId)) {
            return;
          }

          const rollbackSnapshot = trackedOp?.snapshot ?? legacySnapshot;
          await guarded(
            async () => {
              const result = await backend.restoreCard(cardId);
              restored = result;
              if (trackedOp) cardDeleteOps.delete(trackedOp.opId);
              const reparented = new Map(
                result.reparentedChildren.map((child) => [child.id, child]),
              );
              set((state) => ({
                cards: [...state.cards.filter((c) => c.id !== result.card.id), result.card],
                nodes: [
                  ...state.nodes
                    .filter((n) => !result.nodes.some((restoredNode) => restoredNode.id === n.id))
                    .map((n) => reparented.get(n.id) ?? n),
                  ...result.nodes,
                ],
                edges: [
                  ...state.edges.filter(
                    (e) => !result.edges.some((restoredEdge) => restoredEdge.id === e.id),
                  ),
                  ...result.edges,
                ],
              }));
              const restoredNode = result.nodes[0];
              if (restoredNode) {
                get().revealNode(restoredNode.id);
              }
            },
            () => {
              if (trackedOp) trackedOp.claimedByUndo = false;
              set((state) => {
                const undoableDeletions: UndoableDeletion[] =
                  opId !== null
                    ? insertUndoableDeletionByOpId(state.undoableDeletions, {
                        opId,
                        kind: 'card',
                        targetId: cardId,
                      })
                    : state.undoableDeletions;
                const rollbackEntry =
                  rollbackSnapshot && opId !== null && rollbackSnapshot.opId !== opId
                    ? { ...rollbackSnapshot, opId }
                    : rollbackSnapshot;
                return {
                  deletedCardHistory: rollbackEntry
                    ? insertHistoryByOpId(state.deletedCardHistory, rollbackEntry)
                    : state.deletedCardHistory,
                  undoableDeletions,
                  deletionOrder:
                    opId !== null
                      ? undoableDeletions.map((entry) => entry.kind)
                      : [...state.deletionOrder, 'card'],
                };
              });
            },
          );
        };

        await enqueueCardGraphOp(run);
        return restored;
      },

      async saveViewport(viewport) {
        const { notebook } = get();
        if (!notebook) return;
        set({ notebook: { ...notebook, viewport } });
        await guarded(() => backend.saveNotebookViewport(notebook.id, viewport));
      },

      async exportNotebookMarkdown() {
        const { notebook } = get();
        if (!notebook) return null;
        let summary: MarkdownExportResult | null = null;
        await guarded(async () => {
          summary = await backend.exportNotebookMarkdown(notebook.id);
        });
        return summary;
      },

      async updateReadingPreferences(patch) {
        const previous = get().readingPreferences;
        const next: ReadingPreferences = { ...previous, ...patch };
        const seq = ++preferencesSaveSeq;
        set({ readingPreferences: next });
        const run = preferencesWriteChain.then(() =>
          guarded(
            async () => {
              const saved = await backend.saveReadingPreferences(next);
              if (seq === preferencesSaveSeq) {
                set({ readingPreferences: saved });
              }
            },
            () => {
              if (seq === preferencesSaveSeq) {
                set({ readingPreferences: previous });
              }
            },
          ),
        );
        preferencesWriteChain = run.catch(() => undefined);
        await run;
      },

      async loadPdfLayout(documentId) {
        let layout: PdfLayout = DEFAULT_PDF_LAYOUT;
        try {
          layout = await backend.getPdfLayout(documentId);
        } catch (error) {
          // The document still opens, in the default layout.
          set({ error: describeError(error) });
        }
        // A save made while this was loading is newer than what was read, and a tab
        // closed meanwhile must not get its cache back: reopening reads the backend.
        const state = get();
        if (state.pdfLayouts[documentId] || !state.openDocumentIds.includes(documentId)) return;
        set((state) => ({ pdfLayouts: { ...state.pdfLayouts, [documentId]: layout } }));
      },

      async savePdfLayout(documentId, layout) {
        // The viewer already shows the layout, so a failed save keeps it on screen
        // and only reports the error; it is retried by the next change.
        set((state) => ({ pdfLayouts: { ...state.pdfLayouts, [documentId]: layout } }));
        await guarded(async () => {
          await backend.savePdfLayout(documentId, layout);
        });
      },

      async addBookmark(documentId, anchor, label, expectedFileHash) {
        if (isSourceVerificationBlocking(documentId)) return null;
        const resolvedExpectedHash = expectedFileHash ?? getDocumentVersion(documentId).fileHash;
        const targetVersionKey = bookmarkVersionKey(documentId, anchor, resolvedExpectedHash);
        return enqueueBookmarkWrite(targetVersionKey, async () => {
          let created: Bookmark | null = null;
          await guarded(async () => {
            const saved = await backend.createBookmark({
              documentId,
              anchor,
              label: label ?? null,
              expectedFileHash: resolvedExpectedHash,
            });
            created = saved;
            latestBookmarkSnapshotById.set(saved.id, saved);
            if ((pendingBookmarkDeleteCountById.get(saved.id) ?? 0) > 0) {
              return;
            }
            set((state) => {
              const exists = state.bookmarks.some((candidate) => candidate.id === saved.id);
              return {
                bookmarks: exists
                  ? state.bookmarks.map((candidate) =>
                      candidate.id === saved.id ? saved : candidate,
                    )
                  : [...state.bookmarks, saved],
              };
            });
          });
          return created;
        });
      },

      async removeBookmark(bookmarkId) {
        const removed = get().bookmarks.find((bookmark) => bookmark.id === bookmarkId);
        if (!removed) return;
        const versionKey = bookmarkVersionKey(
          removed.documentId,
          removed.anchor,
          removed.sourceFileHash,
        );
        deletedBookmarkVersionKeyById.set(bookmarkId, versionKey);
        pendingBookmarkDeleteCountById.set(
          bookmarkId,
          (pendingBookmarkDeleteCountById.get(bookmarkId) ?? 0) + 1,
        );
        set((state) => ({
          bookmarks: state.bookmarks.filter((bookmark) => bookmark.id !== bookmarkId),
          anchorVerificationByDocumentId: stripIdFromVerificationReport(
            state.anchorVerificationByDocumentId,
            removed.documentId,
            'bookmark',
            bookmarkId,
          ),
        }));
        await enqueueBookmarkWrite(versionKey, async () => {
          let succeeded = false;
          try {
            await guarded(
              async () => {
                await backend.deleteBookmark(bookmarkId);
                succeeded = true;
              },
              () => {
                const restoreSnapshot = latestBookmarkSnapshotById.get(bookmarkId) ?? removed;
                set((state) => ({
                  bookmarks: state.bookmarks.some(
                    (candidate) => candidate.id === restoreSnapshot.id,
                  )
                    ? state.bookmarks
                    : [...state.bookmarks, restoreSnapshot],
                }));
              },
            );
          } finally {
            const remaining = (pendingBookmarkDeleteCountById.get(bookmarkId) ?? 1) - 1;
            if (remaining <= 0) pendingBookmarkDeleteCountById.delete(bookmarkId);
            else pendingBookmarkDeleteCountById.set(bookmarkId, remaining);
            if (succeeded) {
              latestBookmarkSnapshotById.delete(bookmarkId);
              set((state) =>
                state.bookmarks.some((candidate) => candidate.id === bookmarkId)
                  ? {
                      bookmarks: state.bookmarks.filter((candidate) => candidate.id !== bookmarkId),
                    }
                  : state,
              );
            }
          }
        });
      },

      async restoreBookmark(bookmarkId) {
        const executeRestore = async (): Promise<Bookmark | null> => {
          const alreadyPresent = get().bookmarks.find((candidate) => candidate.id === bookmarkId);
          if (alreadyPresent) return alreadyPresent;

          let restored: Bookmark | null = null;
          await guarded(async () => {
            const saved = await backend.restoreBookmark(bookmarkId);
            restored = saved;
            latestBookmarkSnapshotById.set(saved.id, saved);
            if ((pendingBookmarkDeleteCountById.get(saved.id) ?? 0) > 0) {
              return;
            }
            set((state) => ({
              bookmarks: state.bookmarks.some((candidate) => candidate.id === saved.id)
                ? state.bookmarks
                : [...state.bookmarks, saved],
            }));
          });
          return restored;
        };

        const versionKey = deletedBookmarkVersionKeyById.get(bookmarkId);
        if (versionKey !== undefined) {
          return enqueueBookmarkWrite(versionKey, executeRestore);
        }
        return executeRestore();
      },

      async toggleBookmark(documentId, anchor, label, expectedFileHash) {
        const key = bookmarkLocationKey(anchor);
        const { bookmarks, documents, anchorVerificationByDocumentId } = get();
        const existing = bookmarks.find(
          (bookmark) =>
            bookmark.documentId === documentId &&
            bookmarkLocationKey(bookmark.anchor) === key &&
            !isBookmarkNeedsReview(bookmark, documents, anchorVerificationByDocumentId),
        );
        if (existing) {
          await get().removeBookmark(existing.id);
        } else {
          await get().addBookmark(documentId, anchor, label, expectedFileHash);
        }
      },

      jumpToBookmark(bookmarkId) {
        const { bookmarks, documents } = get();
        const bookmark = bookmarks.find((candidate) => candidate.id === bookmarkId);
        if (!bookmark) return;

        if (!documents.some((document) => document.id === bookmark.documentId)) {
          set({ error: 'The source document for this bookmark is no longer available.' });
          return;
        }
        if (isDocumentLocked(bookmark.documentId)) return;

        jumpNonce += 1;
        set((state) => ({
          openDocumentIds: state.openDocumentIds.includes(bookmark.documentId)
            ? state.openDocumentIds
            : [...state.openDocumentIds, bookmark.documentId],
          closedDocumentIds: withoutClosed(state.closedDocumentIds, bookmark.documentId),
          activeDocumentId: bookmark.documentId,
          selection: state.activeDocumentId === bookmark.documentId ? state.selection : null,
          jumpRequest: {
            nonce: jumpNonce,
            documentId: bookmark.documentId,
            annotationId: bookmark.id,
            anchor: bookmark.anchor,
          },
        }));
        persistSession();
        void checkDocumentSource(bookmark.documentId);
      },

      // ---- LAN Book Sync actions (ADR 0008, #144) -------------------------

      async loadLanInterfaces() {
        set((state) => ({
          lanShare: { ...state.lanShare, loading: true, error: null },
        }));
        try {
          const interfaces = await backend.lanListInterfaces();
          set((state) => ({
            lanShare: { ...state.lanShare, interfaces, loading: false },
          }));
          return interfaces;
        } catch (error) {
          set((state) => ({
            lanShare: { ...state.lanShare, loading: false, error: toIpcError(error) },
          }));
          return [];
        }
      },

      async startLanShare(input) {
        set((state) => ({
          lanShare: { ...state.lanShare, loading: true, error: null },
        }));
        try {
          const snapshot = await backend.lanShareStart(input);
          if (snapshot === null) {
            set((state) => ({
              lanShare: { ...state.lanShare, loading: false },
            }));
            return null;
          }
          if (!isLanShareSnapshot(snapshot)) {
            throw { code: 'internal', message: 'invalid LAN share snapshot payload' };
          }
          set((state) => ({
            lanShare: { ...state.lanShare, snapshot, loading: false },
          }));
          return snapshot;
        } catch (error) {
          set((state) => ({
            lanShare: { ...state.lanShare, loading: false, error: toIpcError(error) },
          }));
          return null;
        }
      },

      async refreshLanShareStatus() {
        try {
          const snapshot = await backend.lanShareStatus();
          if (!isLanShareSnapshot(snapshot)) return null;
          set((state) => ({
            lanShare: { ...state.lanShare, snapshot },
          }));
          return snapshot;
        } catch (error) {
          set((state) => ({
            lanShare: { ...state.lanShare, error: toIpcError(error) },
          }));
          return null;
        }
      },

      async regenerateLanShareCode() {
        set((state) => ({
          lanShare: { ...state.lanShare, loading: true, error: null },
        }));
        try {
          const snapshot = await backend.lanShareRegenerateCode();
          if (!isLanShareSnapshot(snapshot)) {
            throw { code: 'internal', message: 'invalid LAN share snapshot payload' };
          }
          set((state) => ({
            lanShare: { ...state.lanShare, snapshot, loading: false },
          }));
          return snapshot;
        } catch (error) {
          set((state) => ({
            lanShare: { ...state.lanShare, loading: false, error: toIpcError(error) },
          }));
          return null;
        }
      },

      async stopLanShare() {
        set((state) => ({
          lanShare: { ...state.lanShare, loading: true, error: null },
        }));
        try {
          const snapshot = await backend.lanShareStop();
          set((state) => ({
            lanShare: {
              ...state.lanShare,
              snapshot: isLanShareSnapshot(snapshot) ? snapshot : { ...INITIAL_LAN_SHARE_SNAPSHOT },
              loading: false,
            },
          }));
          return snapshot;
        } catch (error) {
          set((state) => ({
            lanShare: { ...state.lanShare, loading: false, error: toIpcError(error) },
          }));
          return null;
        }
      },

      async disconnectLanSharePeer() {
        set((state) => ({
          lanShare: { ...state.lanShare, loading: true, error: null },
        }));
        try {
          const snapshot = await backend.lanShareDisconnectPeer();
          set((state) => ({
            lanShare: {
              ...state.lanShare,
              snapshot: isLanShareSnapshot(snapshot) ? snapshot : { ...INITIAL_LAN_SHARE_SNAPSHOT },
              loading: false,
            },
          }));
          return snapshot;
        } catch (error) {
          set((state) => ({
            lanShare: { ...state.lanShare, loading: false, error: toIpcError(error) },
          }));
          return null;
        }
      },

      async loadLanTrustedReceivers() {
        const requestSeq = (lanTrustedReceiversSeq += 1);
        try {
          const trusted = await backend.lanShareListTrustedReceivers();
          if (lanTrustedReceiversSeq !== requestSeq) {
            return get().lanTrustedReceivers;
          }
          set({ lanTrustedReceivers: trusted });
          return trusted;
        } catch (error) {
          if (lanTrustedReceiversSeq !== requestSeq) {
            return get().lanTrustedReceivers;
          }
          set((state) => ({
            lanShare: { ...state.lanShare, error: toIpcError(error) },
          }));
          return [];
        }
      },

      async updateLanTrustedReceiver(input) {
        const mutationSeq = (lanTrustedMutationSeqById.get(input.pairingId) ?? 0) + 1;
        lanTrustedMutationSeqById.set(input.pairingId, mutationSeq);
        try {
          const updated = await backend.lanShareUpdateTrustedReceiver(input);
          lanTrustedReceiversSeq += 1;
          if (lanTrustedMutationSeqById.get(input.pairingId) !== mutationSeq) {
            return updated;
          }
          set((state) => ({
            lanTrustedReceivers: state.lanTrustedReceivers.some(
              (item) => item.pairingId === updated.pairingId,
            )
              ? state.lanTrustedReceivers.map((item) =>
                  item.pairingId === updated.pairingId ? updated : item,
                )
              : [updated, ...state.lanTrustedReceivers],
            lanShare: { ...state.lanShare, error: null },
          }));
          return updated;
        } catch (error) {
          set((state) => ({
            lanShare: { ...state.lanShare, error: toIpcError(error) },
          }));
          return null;
        }
      },

      async forgetLanTrustedReceiver(pairingId) {
        const mutationSeq = (lanTrustedMutationSeqById.get(pairingId) ?? 0) + 1;
        lanTrustedMutationSeqById.set(pairingId, mutationSeq);
        try {
          const removed = await backend.lanShareForgetTrustedReceiver(pairingId);
          lanTrustedReceiversSeq += 1;
          if (lanTrustedMutationSeqById.get(pairingId) !== mutationSeq) {
            return removed;
          }
          set((state) => ({
            lanTrustedReceivers: state.lanTrustedReceivers.filter(
              (item) => item.pairingId !== pairingId,
            ),
            lanShare: { ...state.lanShare, error: null },
          }));
          return removed;
        } catch (error) {
          set((state) => ({
            lanShare: { ...state.lanShare, error: toIpcError(error) },
          }));
          return false;
        }
      },

      clearLanShareError() {
        set((state) => ({
          lanShare: { ...state.lanShare, error: null },
        }));
      },

      async loadLanImportHistory() {
        try {
          const [recentAddresses, hasSavedPairings] = await Promise.all([
            backend.lanImportListRecentAddresses(),
            backend.lanImportHasSavedPairings(),
          ]);
          set({
            lanRecentSourceAddresses: recentAddresses,
            lanHasSavedPairings: hasSavedPairings,
          });
        } catch {
          // Non-fatal: manual entry and code-based pairing continue to work.
        }
      },

      async connectLanImport(address, code) {
        if (activeDisconnectPromise !== null || get().lanImport.phase === 'disconnecting') {
          return null;
        }
        const epoch = (lanImportEpoch += 1);
        lanImportOpSeq += 1;
        lanImportCatalogSeq += 1;
        const previousSessionId =
          activeImportSessionId ?? get().lanImport.session?.sessionId ?? null;
        activeImportSessionId = null;
        if (previousSessionId) {
          void backend.lanImportDisconnect(previousSessionId).catch(() => undefined);
        }
        const operationId = crypto.randomUUID();
        set({
          lanImport: {
            ...INITIAL_LAN_IMPORT_SLICE,
            phase: 'connecting',
            activeOperationId: operationId,
          },
        });
        try {
          const session = await backend.lanImportConnect({ address, code, operationId });
          if (lanImportEpoch !== epoch || cancelledLanImportOps.has(operationId)) {
            // Disconnect, Cancel, or a newer connect invalidated this pairing while
            // in flight; proactively end the orphaned session on the source.
            void backend.lanImportDisconnect(session.sessionId).catch(() => undefined);
            if (lanImportEpoch === epoch) {
              set({
                lanImport: {
                  ...INITIAL_LAN_IMPORT_SLICE,
                  phase: 'idle',
                  error: { code: 'lan_cancelled', message: 'Connection cancelled.' },
                },
              });
            }
            return null;
          }
          // Expose `sessionId` immediately so a Disconnect during slow catalog fetch
          // can tear down this session synchronously and cleanly.
          activeImportSessionId = session.sessionId;
          set((state) =>
            lanImportEpoch === epoch
              ? {
                  lanImport: {
                    ...state.lanImport,
                    session,
                  },
                }
              : state,
          );
          const rawCatalog = await backend.lanImportCatalog(session.sessionId, operationId);
          if (lanImportEpoch !== epoch || cancelledLanImportOps.has(operationId)) {
            if (lanImportEpoch === epoch) {
              const staleSessionId = activeImportSessionId;
              activeImportSessionId = null;
              if (staleSessionId) {
                void backend.lanImportDisconnect(staleSessionId).catch(() => undefined);
              }
              set({
                lanImport: {
                  ...INITIAL_LAN_IMPORT_SLICE,
                  phase: 'idle',
                  error: { code: 'lan_cancelled', message: 'Connection cancelled.' },
                },
              });
            }
            return null;
          }
          const catalog = rawCatalog.filter(isCatalogBookClassification);
          set({
            lanImport: {
              phase: 'catalog',
              session,
              catalog,
              plan: null,
              planProgress: null,
              executionProgress: null,
              executionReport: null,
              activeOperationId: null,
              error: null,
            },
          });
          // Explicitly confirm recent source address commit ONLY after the UI
          // has received the catalog and entered the `catalog` phase. Errors are
          // non-fatal and decoupled so history writes never disconnect a live session (#243).
          const commitPromise = backend
            .lanImportCommitRecentAddress(session.sessionId, operationId)
            .then((committed) => {
              if (committed) {
                void get().loadLanImportHistory();
              }
              return committed;
            })
            .catch(() => false);
          pendingRecentAddressCommit = commitPromise;
          void commitPromise.finally(() => {
            if (pendingRecentAddressCommit === commitPromise) {
              pendingRecentAddressCommit = null;
            }
          });
          await commitPromise;
          return session;
        } catch (error) {
          if (lanImportEpoch !== epoch) {
            return null;
          }
          const staleSessionId = activeImportSessionId;
          activeImportSessionId = null;
          if (staleSessionId) {
            void backend.lanImportDisconnect(staleSessionId).catch(() => undefined);
          }
          set({
            lanImport: {
              ...INITIAL_LAN_IMPORT_SLICE,
              phase: 'idle',
              error: toIpcError(error),
            },
          });
          return null;
        } finally {
          cancelledLanImportOps.delete(operationId);
        }
      },

      async refreshLanImportCatalog() {
        const session = get().lanImport.session;
        if (!session) return [];
        const epoch = lanImportEpoch;
        const catalogSeq = (lanImportCatalogSeq += 1);
        try {
          const rawCatalog = await backend.lanImportCatalog(session.sessionId);
          if (lanImportEpoch !== epoch || lanImportCatalogSeq !== catalogSeq) return [];
          const catalog = rawCatalog.filter(isCatalogBookClassification);
          set((state) => ({
            lanImport: { ...state.lanImport, catalog, error: null },
          }));
          return catalog;
        } catch (error) {
          if (lanImportEpoch !== epoch || lanImportCatalogSeq !== catalogSeq) return [];
          set((state) => ({
            lanImport: { ...state.lanImport, error: toIpcError(error) },
          }));
          return [];
        }
      },

      async planLanImport(bookIds) {
        const { session, phase } = get().lanImport;
        if (!session || phase === 'importing') return null;
        const epoch = lanImportEpoch;
        const opSeq = (lanImportOpSeq += 1);
        const operationId = crypto.randomUUID();
        set((state) => ({
          lanImport: {
            ...state.lanImport,
            phase: 'planning',
            plan: null,
            planProgress: { completedBooks: 0, totalBooks: bookIds.length, bookId: '' },
            activeOperationId: operationId,
            error: null,
          },
        }));
        try {
          const result = await backend.lanImportPlan(
            { sessionId: session.sessionId, bookIds, operationId },
            (progress) => {
              if (lanImportEpoch !== epoch || lanImportOpSeq !== opSeq) return;
              set((state) => ({
                lanImport: { ...state.lanImport, planProgress: progress },
              }));
            },
          );
          if (lanImportEpoch !== epoch || lanImportOpSeq !== opSeq) return null;
          if (!isLanImportPlanResult(result)) {
            throw { code: 'internal', message: 'invalid LAN import plan payload' };
          }
          set((state) => ({
            lanImport: {
              ...state.lanImport,
              phase: 'preview',
              plan: result,
              activeOperationId: null,
              error: null,
            },
          }));
          return result;
        } catch (error) {
          if (lanImportEpoch !== epoch || lanImportOpSeq !== opSeq) return null;
          set((state) => ({
            lanImport: {
              ...state.lanImport,
              phase: 'catalog',
              planProgress: null,
              activeOperationId: null,
              error: toIpcError(error),
            },
          }));
          return null;
        }
      },

      async executeLanImport(decisions) {
        const { session, plan, phase } = get().lanImport;
        if (!session || !plan || phase === 'importing') return null;
        const epoch = lanImportEpoch;
        const opSeq = (lanImportOpSeq += 1);
        const operationId = crypto.randomUUID();
        set((state) => ({
          lanImport: {
            ...state.lanImport,
            phase: 'importing',
            executionProgress: null,
            executionReport: null,
            activeOperationId: operationId,
            error: null,
          },
        }));

        const pendingRefreshes: Array<Promise<unknown>> = [];
        const refreshedDocIds = new Set<string>();
        const enqueueBookRefresh = (docId: string) => {
          if (refreshedDocIds.has(docId)) return;
          refreshedDocIds.add(docId);
          const wasMissing = get().documentSourceStatuses[docId]?.state === 'missing';
          const refreshBook = async () => {
            await get().refreshDocument(docId);
            await get().refreshBookmarks(docId);
            // When a managed book is restored back to its original `<sha256>.<ext>`
            // path (or Rust returns `AlreadyPresent`), `filePath` is unchanged so
            // `refreshDocument` cannot see recovery by path diff alone: re-verify
            // the source file under a per-document sequence + lock epoch guard so
            // a stale response can never overwrite a newer status (`changed`, etc.).
            if (wasMissing && get().documentSourceStatuses[docId]?.state === 'missing') {
              const lockEpoch = getDocumentLockEpoch(docId);
              const verifySeq = nextSourceVerifySeq(docId);
              const beforeDoc = get().documents.find((doc) => doc.id === docId);
              const expectedPath = beforeDoc?.filePath;
              const expectedHash = beforeDoc?.fileHash;
              const verified = await backend.verifyDocumentSource(docId).catch(() => null);
              if (
                verified &&
                sourceVerifySeqs.get(docId) === verifySeq &&
                getDocumentLockEpoch(docId) === lockEpoch
              ) {
                set((state) => {
                  const currentDoc = state.documents.find((doc) => doc.id === docId);
                  if (
                    currentDoc === undefined ||
                    currentDoc.filePath !== expectedPath ||
                    currentDoc.fileHash !== expectedHash ||
                    state.documentSourceStatuses[docId]?.state !== 'missing'
                  ) {
                    return state;
                  }
                  const recovered = verified.state === 'ok';
                  return {
                    documentSourceStatuses: {
                      ...state.documentSourceStatuses,
                      [docId]: verified,
                    },
                    documentSourceVerifications: {
                      ...state.documentSourceVerifications,
                      [docId]: { phase: 'verified' as const },
                    },
                    ...(recovered
                      ? {
                          relinkedNonceByDocumentId: {
                            ...state.relinkedNonceByDocumentId,
                            [docId]: (state.relinkedNonceByDocumentId[docId] ?? 0) + 1,
                          },
                          selection: state.selection?.documentId === docId ? null : state.selection,
                        }
                      : {}),
                  };
                });
              }
            }
          };
          pendingRefreshes.push(refreshBook());
        };

        try {
          const report = await backend.lanImportExecute(
            {
              sessionId: session.sessionId,
              planId: plan.planId,
              decisions,
              operationId,
            },
            (progress) => {
              if (!isLanImportProgress(progress)) return;
              if (lanImportEpoch === epoch && lanImportOpSeq === opSeq) {
                set((state) => ({
                  lanImport: { ...state.lanImport, executionProgress: progress },
                }));
              }
              // Live per-book refresh using `#137` actions (`T-32`, `R2-02`, `R3-06`).
              // Committed books always refresh into the library even if Disconnect raced.
              if (progress.phase === 'bookCompleted' && progress.result.documentId !== null) {
                enqueueBookRefresh(progress.result.documentId);
              }
            },
          );
          if (!isLanImportExecutionReport(report)) {
            await Promise.allSettled(pendingRefreshes);
            if (lanImportEpoch !== epoch || lanImportOpSeq !== opSeq) return null;
            throw { code: 'internal', message: 'invalid LAN import execution report' };
          }
          // Reconcile any committed books whose `bookCompleted` channel event arrived
          // after `lanImportExecute` resolved or was absent, before publishing `results`.
          for (const book of report.books) {
            if (book.documentId !== null) {
              enqueueBookRefresh(book.documentId);
            }
          }
          await Promise.allSettled(pendingRefreshes);
          if (lanImportEpoch !== epoch || lanImportOpSeq !== opSeq) return null;
          set((state) => ({
            lanImport: {
              ...state.lanImport,
              phase: 'results',
              executionReport: report,
              activeOperationId: null,
              error: null,
            },
          }));
          return report;
        } catch (error) {
          await Promise.allSettled(pendingRefreshes);
          if (lanImportEpoch !== epoch || lanImportOpSeq !== opSeq) return null;
          set((state) => ({
            lanImport: {
              ...state.lanImport,
              phase: 'preview',
              activeOperationId: null,
              error: toIpcError(error),
            },
          }));
          return null;
        }
      },

      async cancelLanImportOperation() {
        const operationId = get().lanImport.activeOperationId;
        if (!operationId) return false;
        cancelledLanImportOps.add(operationId);
        try {
          return await backend.lanImportCancel(operationId);
        } catch {
          return false;
        }
      },

      async backToLanImportCatalog() {
        const { session, phase } = get().lanImport;
        if (!session || phase === 'importing') return;
        lanImportOpSeq += 1;
        set((state) => ({
          lanImport: {
            ...state.lanImport,
            phase: 'catalog',
            plan: null,
            planProgress: null,
            executionProgress: null,
            executionReport: null,
            activeOperationId: null,
            error: null,
          },
        }));
        await get().refreshLanImportCatalog();
      },

      async disconnectLanImport() {
        if (activeDisconnectPromise !== null) {
          return activeDisconnectPromise;
        }
        // Synchronously invalidate all in-flight connect/catalog/plan/execute
        // operations before any await so late responses can never resurrect state.
        lanImportEpoch += 1;
        lanImportOpSeq += 1;
        lanImportCatalogSeq += 1;
        const sessionId = activeImportSessionId ?? get().lanImport.session?.sessionId ?? null;
        const operationId = get().lanImport.activeOperationId;
        activeImportSessionId = null;

        if (!operationId && !sessionId) {
          set({
            lanImport: { ...INITIAL_LAN_IMPORT_SLICE },
          });
          return;
        }

        set({
          lanImport: {
            ...INITIAL_LAN_IMPORT_SLICE,
            phase: 'disconnecting',
          },
        });

        activeDisconnectPromise = (async () => {
          try {
            if (pendingRecentAddressCommit) {
              // If the UI already entered `catalog` and immediately closed,
              // flush the in-flight recent-address commit before tearing down
              // the session so the confirmed address is not lost (#243).
              await pendingRecentAddressCommit.catch(() => false);
            }
            if (operationId) {
              await backend.lanImportCancel(operationId).catch(() => false);
            }
            if (sessionId) {
              await backend.lanImportDisconnect(sessionId).catch(() => undefined);
            }
          } finally {
            activeDisconnectPromise = null;
            set({
              lanImport: { ...INITIAL_LAN_IMPORT_SLICE },
            });
          }
        })();

        return activeDisconnectPromise;
      },

      clearLanImportError() {
        set((state) => ({
          lanImport: { ...state.lanImport, error: null },
        }));
      },
    };
  });
}

export const useStudySyncStore = createStudySyncStore(createDefaultBackend());
